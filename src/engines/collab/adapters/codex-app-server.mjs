import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { createTurnObservations } from './turn-observations.mjs';
import { createAdapterCapabilityFacade } from '../adapter-facade.mjs';
import {
  OBSERVABLE_ADAPTER_OPERATIONS,
  collabConstraintsDigest,
} from '../contract.mjs';
import {
  isTrustedCollabExecutionFence,
  validateCollabExecutionFenceHandle,
} from '../execution-fence.mjs';
import { spawnJsonlRpc } from './jsonl-rpc.mjs';
import { buildTurnPrompt } from './turn-prompt.mjs';
import {
  collabAdapterCapability,
  minimalAdapterEnvironment,
  resolveAdapterBinary,
} from './registry.mjs';
import {
  recoveryEventWindow,
  recoveryNextCursor,
} from './recovery-window.mjs';

export const CODEX_APP_SERVER_DEFAULT_BINARY = 'codex';
export const CODEX_APP_SERVER_TRANSPORT = 'app-server';
export const CODEX_APP_SERVER_DEFAULT_PERMISSION_PROFILE = 'relay_p0';

const CLIENT_INFO = Object.freeze({
  name: 'relay_mcp_collab',
  title: 'Relay MCP Collaboration',
  version: '1',
});
const LEGACY_PERMISSION_FIELDS = Object.freeze([
  'readOnly',
  'readOnlyAccess',
  'sandbox',
  'sandboxPolicy',
  'dangerouslyBypassApprovalsAndSandbox',
  'dangerously_bypass_approvals_and_sandbox',
]);
const PERMISSION_REQUEST_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);
const PERMISSION_PROFILE_RE = /^[A-Za-z0-9_-]+$/;
const MAX_TIMER_MS = 2_147_000_000;
const REGISTERED_CODEX_ADAPTERS = new WeakMap();

const nowIso = () => new Date().toISOString();
const safeMessage = (error) => error?.message || String(error);
const success = (status, details = {}) => ({
  ok: true,
  status,
  result: null,
  session: null,
  turn: null,
  ...details,
});
const failure = (status, code, message, details = {}) => ({
  ok: false,
  status,
  code,
  message,
  result: null,
  session: null,
  turn: null,
  ...details,
});
const capabilityFailure = (message, details = {}) =>
  failure('capability_unavailable', 'capability_unavailable', message, details);

const boundedTimeout = (value, fallback, minimum = 25) =>
  Number.isFinite(value)
    ? Math.max(minimum, Math.min(Math.trunc(value), MAX_TIMER_MS))
    : fallback;

const waitFor = (milliseconds, value = null) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(value), milliseconds);
    timer.unref?.();
  });

const withTimeout = async (promise, milliseconds, code, message) => {
  const result = await Promise.race([
    promise.then((value) => ({ value })),
    waitFor(milliseconds, { timeout: true }),
  ]);
  if (result.timeout) throw Object.assign(new Error(message), { code });
  return result.value;
};

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const requestKey = (id) => `${typeof id}:${String(id)}`;
const digestText = (value) => collabConstraintsDigest(value);
const defineRuntimeField = (target, key, value) => {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: false,
    writable: true,
    value,
  });
};

const resolveWorkspace = async (cwd) => {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new Error('trusted workspaceRoot is required');
  }
  const actual = await realpath(path.resolve(cwd));
  const metadata = await stat(actual);
  if (!metadata.isDirectory()) throw new Error(`workspaceRoot is not a directory: ${actual}`);
  return actual;
};

const legacyPermissionFields = (value) =>
  LEGACY_PERMISSION_FIELDS.filter(
    (field) => value && Object.hasOwn(value, field) && value[field] !== undefined,
  );

const EXECUTION_FENCE_RECORD_FIELDS = Object.freeze([
  'version',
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
]);

const executionFenceRecord = (value) => {
  const source = typeof value?.toRecord === 'function' ? value.toRecord() : value;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  return Object.fromEntries(
    EXECUTION_FENCE_RECORD_FIELDS
      .filter((field) => Object.hasOwn(source, field))
      .map((field) => [field, structuredClone(source[field])]),
  );
};

const configurationSelection = (capability, context = {}) => {
  const model = context.model || capability.defaultModel || null;
  if (!model) {
    return capabilityFailure(
      'model is not specified and the verified profile has no effective default model',
    );
  }
  if (!capability.models?.includes(model)) {
    return capabilityFailure(`model is not in the verified profile catalog: ${model}`);
  }
  let effort = context.effort || null;
  if (!effort && capability.supportsEffort === true) {
    effort = model === capability.defaultModel ? capability.defaultEffort || null : null;
  }
  if (capability.supportsEffort === true && !effort) {
    return capabilityFailure(`effort is not specified for model ${model}`);
  }
  if (capability.supportsEffort !== true) effort = null;
  if (
    effort
    && !(capability.modelEfforts?.[model] || capability.efforts || []).includes(effort)
  ) {
    return capabilityFailure(`effort is not supported by model ${model}: ${effort}`);
  }
  const effective = capability.effectiveConfigurations?.find(
    (item) =>
      item.model === model
      && (item.effort ?? null) === (effort ?? null),
  );
  if (!effective) {
    return capabilityFailure(
      `effective configuration is not proven for model ${model} at ${effort || 'no-effort'}`,
    );
  }
  return {
    ok: true,
    configuration: {
      model,
      effort,
      modelSource: context.model ? 'requested' : 'official_default',
      effortSource: context.effort ? 'requested' : 'official_default',
      configurationEvidenceRef: effective.evidenceRef,
    },
  };
};

const capabilityBinding = (capability, configuration) => {
  const binding = {
    adapterId: 'codex',
    version: capability.version,
    evidenceRef: capability.evidenceRef,
    configurationEvidenceRef: configuration.configurationEvidenceRef,
    transport: capability.transport,
    model: configuration.model,
    effort: configuration.effort,
  };
  binding.configurationDigest = digestText(binding);
  return binding;
};

const bindingMatches = (left, right) =>
  Boolean(left && right)
  && left.adapterId === right.adapterId
  && left.version === right.version
  && left.evidenceRef === right.evidenceRef
  && left.configurationEvidenceRef === right.configurationEvidenceRef
  && left.transport === right.transport
  && left.model === right.model
  && left.effort === right.effort
  && left.configurationDigest === right.configurationDigest;

const normalizeTurnInput = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failure('invalid_request', 'invalid_request', 'turn input must be an object');
  }
  if (Object.hasOwn(input, 'instructions')) {
    return failure(
      'invalid_request',
      'invalid_request',
      'turn input cannot carry instructions; only Relay-registered data is accepted',
    );
  }
  const turnId = input.turnId || input.turn?.turnId;
  if (typeof turnId !== 'string' || turnId.trim() === '') {
    return failure('invalid_request', 'invalid_request', 'turn input requires turnId');
  }
  const rawMessages =
    input.messages
    || input.authorizedInputs?.messages
    || [];
  if (!Array.isArray(rawMessages)) {
    return failure('invalid_request', 'invalid_request', 'turn input messages must be an array');
  }
  const messages = [];
  for (const [index, message] of rawMessages.entries()) {
    if (!message || typeof message !== 'object' || typeof message.body !== 'string') {
      return failure(
        'invalid_request',
        'invalid_request',
        `turn input messages[${index}] must contain a string body`,
      );
    }
    messages.push({
      messageId: typeof message.messageId === 'string' ? message.messageId : null,
      sender: typeof message.sender === 'string' ? message.sender : null,
      body: message.body,
      ...(typeof message.resultId === 'string' ? { resultId: message.resultId } : {}),
      ...(typeof message.inReplyTo === 'string' ? { inReplyTo: message.inReplyTo } : {}),
    });
  }
  const rawRefs =
    input.inputRefs
    || input.authorizedInputs?.results?.map((item) => item.resultId).filter(Boolean)
    || [];
  if (!Array.isArray(rawRefs) || rawRefs.some((item) => typeof item !== 'string')) {
    return failure('invalid_request', 'invalid_request', 'turn input inputRefs must be strings');
  }
  return {
    ok: true,
    input: {
      runId: input.runId,
      turnId,
      messages,
      inputRefs: [...rawRefs],
      node: input.node,
      authorizedInputs: input.authorizedInputs,
      inputSnapshot: { reviewCandidate: input.inputSnapshot?.reviewCandidate },
      managedInitiator: input.managedInitiator,
    },
  };
};

const addEvent = (turn, type, data, raw, method = null) => {
  const event = {
    seq: (turn.events.at(-1)?.seq || 0) + 1,
    turnId: turn.turnId,
    type,
    data,
    rawType: method,
    at: nowIso(),
  };
  turn.events.push(event);
  return event;
};

const normalizedResultText = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
};

const runVersionProbe = ({
  binary,
  args = ['--version'],
  cwd,
  env,
  timeoutMs,
  terminationGraceMs,
}) =>
  new Promise((resolve) => {
    const child = spawn(binary, args, {
      cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    const signalGroup = (name) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, name);
        else child.kill(name);
      } catch {
        try {
          child.kill(name);
        } catch {
          // Process close evidence remains authoritative.
        }
      }
    };
    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode: exitCode ?? null,
        signal: signal ?? null,
        stdout: stdout.slice(-64 * 1024),
        stderr: stderr.slice(-64 * 1024),
        timedOut,
        argv: [binary, ...args],
      });
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => {
        if (!settled) signalGroup('SIGKILL');
      }, terminationGraceMs);
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      stderr += safeMessage(error);
      finish(null, null);
    });
    child.on('close', finish);
  });

const extractCodexVersion = (output) => {
  const match = String(output || '').match(/\bcodex-cli\s+([^\s]+)/i)
    || String(output || '').match(/\b([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)/);
  return match?.[1] || null;
};

const configValues = ({
  workspaceRoot,
  permissionProfile,
  effort,
  supportsEffort,
}) => {
  if (!PERMISSION_PROFILE_RE.test(permissionProfile)) {
    throw new Error(`invalid permission profile id: ${permissionProfile}`);
  }
  const filesystemEntries = [
    `${JSON.stringify(':minimal')} = "read"`,
    `${JSON.stringify(workspaceRoot)} = "read"`,
  ].join(', ');
  const values = [
    `default_permissions=${JSON.stringify(permissionProfile)}`,
    `permissions.${permissionProfile}.filesystem={ ${filesystemEntries} }`,
    `permissions.${permissionProfile}.network.enabled=false`,
    `permissions.${permissionProfile}.network.domains={}`,
    'mcp_servers={}',
    'hooks={}',
    'features.apps=false',
    'features.hooks=false',
    'features.plugins=false',
    'web_search="disabled"',
  ];
  if (supportsEffort && effort) {
    values.push(`model_reasoning_effort=${JSON.stringify(effort)}`);
  }
  return values;
};

const appServerArgs = (configuration) => {
  const values = configValues(configuration);
  const args = ['app-server'];
  for (const value of values) args.push('-c', value);
  return args;
};

const threadParams = (session, threadId = null) => ({
  ...(threadId ? { threadId, excludeTurns: true } : {}),
  model: session.model,
  cwd: session.cwd,
  permissions: session.permissionProfile,
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  ...(!threadId ? { serviceName: 'relay_mcp_collab' } : {}),
});

const turnParams = (session, prompt) => ({
  threadId: session.officialRef,
  input: [{ type: 'text', text: prompt }],
  model: session.model,
  cwd: session.cwd,
  permissions: session.permissionProfile,
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  clientUserMessageId: null,
  ...(session.effort ? { effort: session.effort } : {}),
});

const verifyThreadResponse = (result, session) => {
  if (!result || typeof result !== 'object') {
    return failure('error', 'invalid_official_response', 'thread response is not an object');
  }
  if (typeof result.thread?.id !== 'string' || result.thread.id.trim() === '') {
    return failure('error', 'invalid_official_response', 'thread response is missing thread.id');
  }
  const expected = threadParams(session);
  if (
    typeof result.modelProvider !== 'string' || !result.modelProvider.trim()
    || (result.thread.modelProvider !== undefined && result.thread.modelProvider !== result.modelProvider)
    || (session.officialRef && (result.thread.id !== session.officialRef
      || result.modelProvider !== session.modelProvider))
    || result.approvalPolicy !== expected.approvalPolicy
    || result.approvalsReviewer !== expected.approvalsReviewer
  ) {
    return failure('unavailable', 'configuration_mismatch',
      'Codex thread identity, provider, or approval settings are missing or changed');
  }
  if (result.cwd !== session.cwd) {
    return failure(
      'unavailable',
      'configuration_mismatch',
      `thread cwd is ${result.cwd || 'missing'}, expected ${session.cwd}`,
    );
  }
  if (result.model !== session.model) {
    return failure(
      'unavailable',
      'configuration_mismatch',
      `thread model is ${result.model || 'missing'}, expected ${session.model}`,
    );
  }
  if (session.effort && result.reasoningEffort !== session.effort) {
    return failure(
      'unavailable',
      'configuration_mismatch',
      `thread reasoningEffort is ${result.reasoningEffort || 'missing'}, expected ${session.effort}`,
    );
  }
  if (result.activePermissionProfile?.id !== session.permissionProfile) {
    return failure(
      'unavailable',
      'permission_unproven',
      `activePermissionProfile.id is ${result.activePermissionProfile?.id || 'missing'}, expected ${session.permissionProfile}`,
    );
  }
  return success('verified', {
    result: {
      thread: result.thread,
      model: result.model,
      reasoningEffort: result.reasoningEffort ?? null,
      cwd: result.cwd,
      activePermissionProfile: result.activePermissionProfile,
      modelProvider: result.modelProvider ?? null,
      approvalPolicy: result.approvalPolicy ?? null,
      approvalsReviewer: result.approvalsReviewer ?? null,
      instructionSources: result.instructionSources || [],
    },
  });
};

export const createCodexAppServerAdapter = (options = {}) => {
  const profile = options.profile || {};
  const transportFactory = typeof options.transportFactory === 'function'
    ? options.transportFactory
    : null;
  const versionProbeRunner = typeof options.versionProbe === 'function'
    ? options.versionProbe
    : null;
  if (profile.transport !== undefined && profile.transport !== CODEX_APP_SERVER_TRANSPORT) {
    throw new Error(
      `Codex app-server factory requires transport ${CODEX_APP_SERVER_TRANSPORT}; received ${profile.transport}`,
    );
  }
  const binary = resolveAdapterBinary({
    binary: options.binary,
    envKey: 'RELAY_CODEX_BIN',
    command: CODEX_APP_SERVER_DEFAULT_BINARY,
  });
  const initialCapability = collabAdapterCapability('codex', {
    ...profile,
    verified: false,
    transport: CODEX_APP_SERVER_TRANSPORT,
    evidenceRef: profile.evidenceRef || 'unverified:codex-app-server',
    operations: [...OBSERVABLE_ADAPTER_OPERATIONS],
  }, {
    transport: CODEX_APP_SERVER_TRANSPORT,
    operations: [...OBSERVABLE_ADAPTER_OPERATIONS],
  });
  if (!initialCapability.ok) throw new Error('invalid Codex app-server capability profile');

  const observations = createTurnObservations();
  const state = {
    currentCapability: initialCapability.capability,
    capabilityError: null,
    verifiedProfile: null,
    sessions: new WeakMap(),
  };
  const runtimeMap = state.sessions;
  const executionFenceHandles = new WeakMap();
  const requestTimeoutMs = boundedTimeout(options.requestTimeoutMs, 30_000);
  const turnTimeoutMs = boundedTimeout(options.turnTimeoutMs, 10 * 60_000);
  const continuationTimeoutMs = boundedTimeout(
    options.continuationTimeoutMs,
    turnTimeoutMs,
  );
  const closeTimeoutMs = boundedTimeout(options.closeTimeoutMs, 2_000);
  const versionTimeoutMs = boundedTimeout(options.versionTimeoutMs, 15_000);
  const terminationGraceMs = boundedTimeout(options.terminationGraceMs, 1_000);
  const maxLineBytes = options.maxLineBytes;

  const revoke = (reason) => {
    state.currentCapability = {
      ...state.currentCapability,
      verified: false,
      operations: ['probe'],
    };
    state.capabilityError = capabilityFailure(reason);
  };

  const currentTrustedProfile = () => {
    if (state.currentCapability.verified !== true || !state.verifiedProfile) {
      return capabilityFailure(
        'current Codex app-server capability and workspace have not been verified',
      );
    }
    return success('ready', { result: state.verifiedProfile });
  };

  const validateLaunchFence = async (candidate, {
    workspaceRoot,
    writeScope,
    userId,
    grantVersion,
    allowInjectedOmission = false,
  }) => {
    if (!candidate && transportFactory && allowInjectedOmission) {
      return success('ready', { handle: null, record: null });
    }
    if (!candidate) {
      return failure(
        'capability_unavailable',
        'execution_fence_required',
        'a trusted execution fence is required before provider launch',
      );
    }
    if (!transportFactory) {
      if (!isTrustedCollabExecutionFence(candidate)) {
        return failure(
          'capability_unavailable',
          'execution_fence_required',
          'a trusted execution fence is required before provider launch',
        );
      }
      const checked = await validateCollabExecutionFenceHandle(candidate, {
        workspaceRoot,
        writeScope,
        userId,
        grantVersion,
      });
      if (!checked.ok) {
        return failure(
          checked.status || 'capability_unavailable',
          checked.code || 'execution_fence_required',
          checked.message || 'execution fence validation failed',
        );
      }
      return success('ready', {
        handle: candidate,
        record: executionFenceRecord(candidate),
      });
    }
    if (
      candidate.verified !== true
      || typeof candidate.backend !== 'string'
      || candidate.backend.trim() === ''
      || typeof candidate.workspaceRoot !== 'string'
      || !Array.isArray(candidate.writeScope)
    ) {
      return failure(
        'capability_unavailable',
        'execution_fence_required',
        'verified execution fence with backend, workspaceRoot, and writeScope is required',
      );
    }
    const fenceRoot = await realpath(candidate.workspaceRoot).catch(() => null);
    if (fenceRoot !== workspaceRoot) {
      return failure(
        'capability_unavailable',
        'execution_fence_mismatch',
        'execution fence root does not match the resolved session cwd',
      );
    }
    if (
      collabConstraintsDigest(candidate.writeScope)
      !== collabConstraintsDigest(writeScope || [])
    ) {
      return failure(
        'invalid_request',
        'write_scope_changed',
        'execution fence writeScope does not match the managed session',
      );
    }
    if (
      userId !== undefined
      && candidate.userId !== undefined
      && userId !== candidate.userId
    ) {
      return failure(
        'user_constraint_violation',
        'user_constraint_violation',
        'execution fence user does not match the managed session',
      );
    }
    if (
      grantVersion !== undefined
      && candidate.grantVersion !== undefined
      && grantVersion !== candidate.grantVersion
    ) {
      return failure(
        'capability_unavailable',
        'grant_version_changed',
        'execution fence grantVersion does not match the managed session',
      );
    }
    return success('ready', {
      handle: candidate,
      record: executionFenceRecord(candidate),
    });
  };

  const validateContextExecutionFence = async (context, cwd) => {
    const candidate = context.executionFence || options.executionFence || null;
    const checked = await validateLaunchFence(candidate, {
      workspaceRoot: cwd,
      writeScope: context.writeScope || [],
      userId: context.userId,
      grantVersion: context.grantVersion,
      allowInjectedOmission: true,
    });
    if (!checked.ok) return checked;
    const record = checked.record;
    if (!record) {
      return success('verified', {
        record: null,
        handle: checked.handle,
        binding: null,
      });
    }
    return success('verified', {
      record,
      handle: checked.handle,
      binding: {
        digest: collabConstraintsDigest(record),
        writeScopeDigest: collabConstraintsDigest(record.writeScope),
        backend: record.backend,
        workspaceRoot: await realpath(record.workspaceRoot),
        userId: record.userId ?? null,
        grantVersion: record.grantVersion ?? null,
      },
    });
  };

  const validateSessionExecutionFence = async (session) => {
    if (!session.executionFence) return null;
    const binding = session.executionFenceBinding;
    if (!binding) {
      return failure(
        'capability_unavailable',
        'execution_fence_mismatch',
        'managed session execution fence binding is unavailable',
      );
    }
    const fence = executionFenceRecord(session.executionFence);
    if (!fence) {
      return failure(
        'capability_unavailable',
        'execution_fence_mismatch',
        'managed session execution fence record is unavailable',
      );
    }
    const fenceRoot = await realpath(fence.workspaceRoot).catch(() => null);
    if (
      fence.backend !== binding.backend
      || fenceRoot !== binding.workspaceRoot
      || fenceRoot !== session.cwd
    ) {
      return failure(
        'capability_unavailable',
        'execution_fence_mismatch',
        'execution fence backend or workspaceRoot changed after openSession',
      );
    }
    if (
      collabConstraintsDigest(fence.writeScope)
      !== binding.writeScopeDigest
      || collabConstraintsDigest(session.writeScope)
      !== binding.writeScopeDigest
    ) {
      return failure(
        'invalid_request',
        'write_scope_changed',
        'execution fence writeScope changed after openSession',
      );
    }
    if (
      fence.userId !== binding.userId
      || session.userId !== binding.userId
    ) {
      return failure(
        'user_constraint_violation',
        'user_constraint_violation',
        'execution fence user changed after openSession',
      );
    }
    if (
      fence.grantVersion !== binding.grantVersion
      || session.grantVersion !== binding.grantVersion
    ) {
      return failure(
        'capability_unavailable',
        'grant_version_changed',
        'execution fence grantVersion changed after openSession',
      );
    }
    if (binding.digest !== collabConstraintsDigest(fence)) {
      return failure(
        'capability_unavailable',
        'execution_fence_mismatch',
        'managed session execution fence changed after openSession',
      );
    }
    return null;
  };

  const startRuntime = async (session, handlers = {}, executionFence = null) => {
    const args = appServerArgs({
      workspaceRoot: session.cwd,
      permissionProfile: session.permissionProfile,
      effort: session.effort,
      supportsEffort: state.currentCapability.supportsEffort === true,
    });
    const env = minimalAdapterEnvironment(options.env);
    const fenceCheck = await validateLaunchFence(
      executionFence || options.executionFence || null,
      {
        workspaceRoot: session.cwd,
        writeScope: session.writeScope || [],
        userId: session.userId,
        grantVersion: session.grantVersion,
        allowInjectedOmission: true,
      },
    );
    if (!fenceCheck.ok) return fenceCheck;
    const runtime = {
      rpc: null,
      initialized: null,
      currentTurn: null,
      pendingNotifications: [],
      pendingPermissions: new Map(),
      onNotification: handlers.onNotification || (() => {}),
      onRequest: handlers.onRequest || (async () => {
        throw Object.assign(new Error('server request handler is not attached'), {
          rpcCode: -32601,
        });
      }),
      protocolError: null,
      envKeys: Object.keys(env).sort(),
      argv: [binary, ...args],
    };
    const transportOptions = {
      command: binary,
      args,
      cwd: session.cwd,
      env,
      maxLineBytes,
      requestTimeoutMs,
      closeTimeoutMs,
      maxStderrBytes: 64 * 1024,
      onNotification: (message) => runtime.onNotification(message),
      onRequest: (message) => runtime.onRequest(message),
      onProtocolError: (error) => {
        runtime.protocolError = {
          code: error.code,
          message: error.message,
        };
      },
      onError: (error) => {
        runtime.protocolError ||= {
          code: 'process_error',
          message: safeMessage(error),
        };
      },
    };
    runtime.rpc = transportFactory
      ? transportFactory(transportOptions)
      : spawnJsonlRpc({
          ...transportOptions,
          executionFence: fenceCheck.handle,
        });
    if (runtime.rpc?.command) {
      runtime.argv = [
        runtime.rpc.command,
        ...(Array.isArray(runtime.rpc.args) ? runtime.rpc.args : []),
      ];
    }
    try {
      runtime.initialized = await runtime.rpc.request('initialize', {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: true },
      });
      await runtime.rpc.sendNotification('initialized', {});
      return success('initialized', { runtime, env });
    } catch (error) {
      const evidence = await runtime.rpc.close().catch(() => null);
      return failure(
        'capability_unavailable',
        'initialize_failed',
        `Codex app-server initialize failed: ${safeMessage(error)}`,
        {
          audit: {
            argv: runtime.argv,
            cwd: session.cwd,
            envKeys: runtime.envKeys,
            termination: evidence,
          },
        },
      );
    }
  };

  const sessionRuntime = (session) => runtimeMap.get(session) || null;

  const verifySession = async (session, expected = {}) => {
    const trusted = currentTrustedProfile();
    if (!trusted.ok) return trusted;
    if (!session || session.adapterId !== 'codex') {
      return failure('invalid_request', 'invalid_request', 'session belongs to another adapter');
    }
    if (session.closed === true) {
      return failure('invalid_request', 'invalid_request', 'session is closed');
    }
    const expectedConfiguration = configurationSelection(
      state.currentCapability,
      { model: session.model, effort: session.effort },
    );
    if (!expectedConfiguration.ok) return expectedConfiguration;
    const binding = capabilityBinding(
      state.currentCapability,
      expectedConfiguration.configuration,
    );
    if (!bindingMatches(session.capabilityBinding, binding)) {
      return failure(
        'invalid_request',
        'capability_binding_changed',
        'session capability, version, evidence, or configuration changed',
      );
    }
    for (const key of ['participantId', 'role', 'model', 'effort', 'userId', 'grantVersion']) {
      if (expected[key] !== undefined && expected[key] !== session[key]) {
        return failure(
          'invalid_request',
          'configuration_mismatch',
          `${key} does not match the managed session`,
        );
      }
    }
    if (expected.cwd) {
      const requested = await resolveWorkspace(expected.cwd).catch(() => null);
      if (requested !== session.cwd) {
        return failure(
          'invalid_request',
          'configuration_mismatch',
          'cwd does not match the managed session',
        );
      }
    }
    const executionFence = await validateSessionExecutionFence(session);
    if (executionFence) return executionFence;
    return success('verified', { session });
  };

  const handleServerRequest = async (session, message) => {
    if (!PERMISSION_REQUEST_METHODS.has(message.method)) {
      throw Object.assign(
        new Error(`unsupported Codex app-server request: ${message.method}`),
        { rpcCode: -32601 },
      );
    }
    const turn = session.activeTurn;
    if (!turn) {
      throw Object.assign(
        new Error('permission request arrived without an active managed turn'),
        { rpcCode: -32000 },
      );
    }
    const params = message.params || {};
    if (
      params.threadId !== session.officialRef
      || (turn.officialTurnId && params.turnId !== turn.officialTurnId)
    ) {
      throw Object.assign(
        new Error('permission request does not belong to the current official turn'),
        { rpcCode: -32600 },
      );
    }
    const providerActionDigest = digestText({
      method: message.method,
      params,
    });
    const action = message.method === 'item/commandExecution/requestApproval'
      ? {
          kind: 'subprocess',
          argv: [String(params.command || '')],
          ...(params.cwd ? { cwd: String(params.cwd) } : {}),
        }
      : message.method === 'item/fileChange/requestApproval'
        ? {
            kind: 'file_write',
            path: String(params.path || params.filePath || params.itemId || ''),
          }
        : { kind: 'control_plane' };
    const actionDigest = collabConstraintsDigest(action);
    const data = {
      officialRequestId: String(message.id),
      officialRequestRawId: message.id,
      officialMethod: message.method,
      params,
      actionDigest,
      providerActionDigest,
      action,
    };
    const event = addEvent(
      turn,
      'permission_request',
      data,
      message,
      message.method,
    );
    turn.permissionRequests.push(event);
    const pending = {
      key: requestKey(message.id),
      officialRequestRawId: message.id,
      event,
      session,
      turn,
      actionDigest,
      grantVersion: turn.grantVersion,
      receivedAt: nowIso(),
      settled: deferred(),
    };
    sessionRuntime(session).pendingPermissions.set(pending.key, pending);
    turn.permissionGate.resolve(event);
    return { defer: true };
  };

  const processNotification = (session, message) => {
    const turn = session.activeTurn;
    if (!turn) return;
    const params = message.params || {};
    const threadId =
      params.threadId
      || params.thread?.id
      || null;
    if (threadId && threadId !== session.officialRef) {
      addEvent(turn, 'event', { ignored: 'foreign_thread', params }, message, message.method);
      return;
    }
    if (message.method === 'turn/started') {
      if (params.turn?.id) turn.officialTurnId ||= params.turn.id;
      addEvent(turn, 'session', { officialRef: session.officialRef }, message, message.method);
      return;
    }
    if (message.method === 'item/completed') {
      const item = params.item;
      const itemTurnId = params.turnId || params.turn?.id || null;
      const current = !itemTurnId || itemTurnId === turn.officialTurnId;
      if (item?.type === 'agentMessage' && typeof item.text === 'string') {
        if (current) {
          turn.result = {
            text: item.text,
            final: true,
            itemId: item.id || null,
            phase: item.phase || null,
          };
          addEvent(turn, 'result', turn.result, message, message.method);
        } else {
          addEvent(
            turn,
            'event',
            { ignored: 'foreign_turn', itemTurnId, item },
            message,
            message.method,
          );
        }
        return;
      }
      addEvent(turn, 'event', params, message, message.method);
      return;
    }
    if (message.method === 'turn/completed') {
      const completedId = params.turn?.id || null;
      if (completedId && turn.officialTurnId && completedId !== turn.officialTurnId) {
        addEvent(turn, 'event', { ignored: 'foreign_turn', params }, message, message.method);
        return;
      }
      turn.officialTurnId ||= completedId;
      turn.terminal = {
        status: params.turn?.status || 'failed',
        error: params.turn?.error || null,
        completedAt: params.turn?.completedAt || null,
        raw: params.turn || null,
      };
      addEvent(turn, 'termination', {
        completed: turn.terminal.status === 'completed',
        reason: turn.terminal.status,
        error: turn.terminal.error,
      }, message, message.method);
      if (completedId && completedId === turn.officialTurnId
        && ['completed', 'interrupted', 'failed'].includes(params.turn?.status)) {
        observations.finish(turn, params.turn.status, { officialTurnId: completedId });
      }
      turn.completion.resolve(turn.terminal);
      return;
    }
    if (message.method === 'serverRequest/resolved') {
      const runtime = sessionRuntime(session);
      const pending = runtime?.pendingPermissions.get(requestKey(params.requestId));
      if (pending) {
        pending.resolvedAt = nowIso();
        pending.event.data.resolvedAt = pending.resolvedAt;
        pending.settled.resolve({
          requestId: params.requestId,
          resolvedAt: pending.resolvedAt,
        });
      }
      addEvent(turn, 'event', params, message, message.method);
      return;
    }
    addEvent(turn, 'event', params, message, message.method);
  };

  const handleNotification = (session, message) => {
    const runtime = sessionRuntime(session);
    const turn = session.activeTurn;
    if (!turn) return;
    if (!turn.officialTurnId) {
      runtime?.pendingNotifications.push(message);
      return;
    }
    processNotification(session, message);
  };

  const flushPendingNotifications = (session) => {
    const runtime = sessionRuntime(session);
    if (!runtime?.pendingNotifications.length) return;
    const pending = runtime.pendingNotifications.splice(0);
    for (const message of pending) processNotification(session, message);
  };

  const commandApprovalDecision = (decision) => {
    if (decision.decision === 'allow') return 'accept';
    if (
      decision.decision === 'deny'
      && ['cancel', 'accept', 'decline'].includes(decision.permissionDecision)
    ) {
      return decision.permissionDecision;
    }
    return 'decline';
  };

  const permissionPayload = (pending, decision) => {
    if (pending.event.data.officialMethod === 'item/permissions/requestApproval') {
      return {
        permissions: decision.decision === 'allow'
          ? structuredClone(pending.event.data.params.permissions || {})
          : {},
        scope: 'turn',
      };
    }
    return {
      decision: commandApprovalDecision(decision),
    };
  };

  const completeTurn = (session, turn, decision = null) => {
    if (turn.finalReceipt) return turn.finalReceipt;
    const terminal = turn.terminal;
    let receipt;
    if (!terminal) {
      turn.status = 'effect_unknown';
      receipt = failure(
        'effect_unknown',
        'effect_unknown',
        'turn ended without a matching official terminal event',
        { session, turn },
      );
    } else if (terminal.status === 'failed') {
      turn.status = 'failed';
      const errorText = terminal.error?.message || JSON.stringify(terminal.error || {});
      receipt = failure('error', 'turn_failed', errorText || 'Codex app-server turn failed', {
        session,
        turn,
      });
    } else if (terminal.status !== 'completed') {
      turn.status = 'cancelled';
      receipt = failure(
        'cancelled',
        'cancelled',
        `Codex app-server turn ended with status ${terminal.status}`,
        { session, turn },
      );
    } else if (!turn.result?.text) {
      turn.status = 'error';
      receipt = failure(
        'error',
        'missing_result',
        'Codex app-server completed without a current agentMessage result',
        { session, turn },
      );
    } else {
      const body = normalizedResultText(turn.result.text);
      if (decision === 'deny') {
        turn.status = 'denied';
        receipt = success('denied', {
          result: turn.result,
          body,
          outcome: 'propose',
          session,
          turn,
        });
      } else {
        turn.status = 'completed';
        receipt = success('completed', {
          result: turn.result,
          body,
          outcome: 'propose',
          session,
          turn,
        });
      }
    }
    turn.finishedAt = nowIso();
    if (!turn.pushedToSession) {
      session.turns.push(turn);
      turn.pushedToSession = true;
    }
    if (session.activeTurn === turn) session.activeTurn = null;
    const runtime = sessionRuntime(session);
    if (runtime?.currentTurn === turn) runtime.currentTurn = null;
    turn.finalReceipt = receipt;
    return receipt;
  };

  const retireTimedOutCancellation = async (session, turn, runtime, error) => {
    const closeEvidence = await runtime.rpc.close().catch((closeError) => ({
      exited: false,
      error: safeMessage(closeError),
    }));
    session.closed = true;
    session.status = 'effect_unknown';
    session.activeTurn = null;
    runtime.currentTurn = null;
    turn.status = 'effect_unknown';
    turn.audit = {
      ...(turn.audit || {}),
      termination: {
        operation: 'cancelTurn',
        error: safeMessage(error),
        close: closeEvidence,
      },
    };
    runtimeMap.delete(session);
    const sessionIndex = (state.openSessions || []).indexOf(session);
    if (sessionIndex >= 0) state.openSessions.splice(sessionIndex, 1);
    return closeEvidence;
  };

  const waitForTurn = (turn, timeoutMs) =>
    withTimeout(
      Promise.race([
        turn.completion.promise.then((terminal) => ({
          type: 'terminal',
          terminal,
        })),
        turn.permissionGate.promise.then((permission) => ({
          type: 'permission',
          permission,
        })),
      ]),
      timeoutMs,
      'turn_timeout',
      `Codex app-server turn ${turn.turnId} did not settle within ${timeoutMs}ms`,
    );

  const adapter = {
    adapterId: 'codex',
    fenceCustody: 'context',
    binary,
    transport: CODEX_APP_SERVER_TRANSPORT,
    getCapability: () => structuredClone(state.currentCapability),
    getCapabilityError: () => state.capabilityError,

    async probe(input = {}) {
      if (input.runVerification !== true) {
        return capabilityFailure(
          'Codex app-server probe requires runVerification=true',
        );
      }
      if (
        profile.status !== 'ready'
        || profile.verified !== true
        || profile.authentication?.status !== 'authenticated'
      ) {
        return capabilityFailure(
          'trusted Codex app-server profile requires ready, verified, authenticated source evidence',
        );
      }
      const permissionProfile =
        input.profile?.permissionProfile
        || profile.permissionProfile
        || options.permissionProfile
        || CODEX_APP_SERVER_DEFAULT_PERMISSION_PROFILE;
      if (!PERMISSION_PROFILE_RE.test(permissionProfile)) {
        return capabilityFailure(`invalid permission profile id: ${permissionProfile}`);
      }
      let workspace;
      try {
        workspace = await resolveWorkspace(
          input.workspaceRoot
          || profile.workspaceRoot
          || options.workspaceRoot,
        );
      } catch (error) {
        return capabilityFailure(safeMessage(error));
      }
      const env = minimalAdapterEnvironment(options.env);
      const probeFence = input.executionFence || options.executionFence || null;
      const fenceCheck = await validateLaunchFence(probeFence, {
        workspaceRoot: workspace,
        writeScope: probeFence?.writeScope || [],
        userId: input.userId,
        grantVersion: input.grantVersion,
        allowInjectedOmission: Boolean(transportFactory && versionProbeRunner),
      });
      if (!fenceCheck.ok) return fenceCheck;
      const version = versionProbeRunner
        ? await versionProbeRunner({
            binary,
            args: ['--version'],
            cwd: workspace,
            env,
            timeoutMs: versionTimeoutMs,
            terminationGraceMs,
          })
        : await (() => {
            const invocation = fenceCheck.handle.wrapInvocation({
              binary,
              args: ['--version'],
              cwd: workspace,
            });
            return runVersionProbe({
              binary: invocation.binary,
              args: invocation.args,
              cwd: workspace,
              env,
              timeoutMs: versionTimeoutMs,
              terminationGraceMs,
            });
          })();
      const actualVersion = extractCodexVersion(version.stdout);
      if (
        version.exitCode !== 0
        || version.timedOut
        || actualVersion !== profile.version
      ) {
        revoke(
          `Codex version mismatch: expected ${profile.version || 'unknown'}, observed ${actualVersion || 'unavailable'}`,
        );
        return capabilityFailure(
          `Codex version mismatch: expected ${profile.version || 'unknown'}, observed ${actualVersion || 'unavailable'}`,
          {
            audit: {
              version,
              argv: [binary, '--version'],
              cwd: workspace,
              envKeys: Object.keys(env).sort(),
            },
          },
        );
      }

      const probeSession = {
        cwd: workspace,
        writeScope: [...(probeFence?.writeScope || [])],
        model: profile.defaultModel || null,
        effort: profile.defaultEffort || null,
        permissionProfile,
        role: 'probe',
        participantId: 'relay-probe',
        userId: input.userId ?? probeFence?.userId,
        grantVersion: input.grantVersion ?? probeFence?.grantVersion,
      };
      const started = await startRuntime(probeSession, {}, fenceCheck.handle);
      if (!started.ok) return started;
      let permissionProfiles;
      try {
        permissionProfiles = await started.runtime.rpc.request(
          'permissionProfile/list',
          { cwd: workspace },
          { timeoutMs: requestTimeoutMs },
        );
      } catch (error) {
        const termination = await started.runtime.rpc.close().catch(() => null);
        revoke(`permission profile proof failed: ${safeMessage(error)}`);
        return capabilityFailure(`permission profile proof failed: ${safeMessage(error)}`, {
          audit: {
            argv: started.runtime.argv,
            envKeys: started.runtime.envKeys,
            termination,
          },
        });
      }
      const active = permissionProfiles?.data?.find(
        (item) => item.id === permissionProfile && item.allowed === true,
      );
      if (!active) {
        const termination = await started.runtime.rpc.close().catch(() => null);
        revoke(`permission profile is not allowed by the effective requirements: ${permissionProfile}`);
        return capabilityFailure(
          `permission profile is not allowed by the effective requirements: ${permissionProfile}`,
          {
            audit: {
              argv: started.runtime.argv,
              envKeys: started.runtime.envKeys,
              permissionProfiles,
              termination,
            },
          },
        );
      }
      const termination = await started.runtime.rpc.close().catch(() => null);
      const measured = collabAdapterCapability('codex', {
        ...profile,
        verified: true,
        transport: CODEX_APP_SERVER_TRANSPORT,
        operations: [...OBSERVABLE_ADAPTER_OPERATIONS],
      }, {
        transport: CODEX_APP_SERVER_TRANSPORT,
        operations: [...OBSERVABLE_ADAPTER_OPERATIONS],
      });
      if (!measured.ok) {
        revoke('measured Codex capability profile failed contract validation');
        return capabilityFailure(
          'measured Codex capability profile failed contract validation',
          { receipt: measured.receipt },
        );
      }
      state.currentCapability = measured.capability;
      state.capabilityError = null;
      state.verifiedProfile = {
        ...profile,
        workspaceRoot: workspace,
        permissionProfile,
        capability: measured.capability,
      };
      return success('ready', {
        capability: measured.capability,
        result: {
          version: actualVersion,
          versionOutput: version.stdout.trim(),
          workspace,
          permissionProfile,
          permissionProfileAllowed: true,
          experimentalApi: true,
          transport: CODEX_APP_SERVER_TRANSPORT,
        },
        audit: {
          argv: [binary, '--version'],
          appServerArgv: started.runtime.argv,
          cwd: workspace,
          envKeys: started.runtime.envKeys,
          termination,
        },
      });
    },

    async openSession(context = {}) {
      const trusted = currentTrustedProfile();
      if (!trusted.ok) return trusted;
      const legacy = legacyPermissionFields(context);
      if (legacy.length) {
        return failure(
          'unavailable',
          'unsupported_legacy_permission',
          `legacy permission fields are unavailable: ${legacy.join(', ')}`,
        );
      }
      if (context.instructions !== undefined) {
        return failure(
          'invalid_request',
          'invalid_request',
          'session instructions must come from the trusted profile',
        );
      }
      const participant = context.participant || {};
      const participantId = context.participantId || participant.participantId;
      const role = context.role || participant.role || context.node?.role;
      if (!participantId || !role) {
        return failure(
          'invalid_request',
          'invalid_request',
          'openSession requires participantId and role',
        );
      }
      const selection = configurationSelection(state.currentCapability, {
        model: context.model || participant.model,
        effort: context.effort || participant.effort,
      });
      if (!selection.ok) return selection;
      if (
        context.permissionProfile !== undefined
        && context.permissionProfile !== state.verifiedProfile.permissionProfile
      ) {
        return failure(
          'unavailable',
          'permission_unproven',
          `session permission profile must be ${state.verifiedProfile.permissionProfile}`,
        );
      }
      let cwd;
      try {
        cwd = await resolveWorkspace(
          context.cwd
          || context.workspaceRoot
          || state.verifiedProfile.workspaceRoot,
        );
      } catch (error) {
        return failure('invalid_request', 'invalid_request', safeMessage(error));
      }
      if (cwd !== state.verifiedProfile.workspaceRoot) {
        return capabilityFailure(
          `session cwd is outside the verified node workspace: ${cwd}`,
        );
      }
      const executionFence = await validateContextExecutionFence(context, cwd);
      if (!executionFence.ok) return executionFence;
      const session = {
        adapterId: 'codex',
        transport: CODEX_APP_SERVER_TRANSPORT,
        relaySessionId: context.sessionId || context.relaySessionId || null,
        officialSessionSeed: context.sessionId || context.relaySessionId || null,
        officialRef: null,
        cwd,
        participantId,
        role,
        model: selection.configuration.model,
        effort: selection.configuration.effort,
        permissionProfile: state.verifiedProfile.permissionProfile,
        capabilityBinding: capabilityBinding(
          state.currentCapability,
          selection.configuration,
        ),
        configurationSource: selection.configuration,
        writeScope: Array.isArray(context.writeScope) ? [...context.writeScope] : [],
        userId: context.userId
          ?? executionFence.binding?.userId
          ?? null,
        grantVersion: Number.isInteger(context.grantVersion)
          ? context.grantVersion
          : executionFence.binding?.grantVersion ?? 0,
        executionFence: executionFence.record,
        executionFenceBinding: executionFence.binding || null,
        permissionApprovals: Array.isArray(context.permissionApprovals)
          ? structuredClone(context.permissionApprovals)
          : [],
        historyRefs: [],
        rebuiltFrom: null,
        status: 'opening',
        closed: false,
        activeTurn: null,
        turns: [],
        events: [],
        audit: [],
      };
      if (executionFence.handle) {
        defineRuntimeField(session, 'runtimeExecutionFence', executionFence.handle);
      }
      if (executionFence.handle) {
        executionFenceHandles.set(session, executionFence.handle);
      }
      defineRuntimeField(
        session,
        'permissionApprovalConsumer',
        typeof context.permissionApprovalConsumer === 'function'
          ? context.permissionApprovalConsumer
          : null,
      );
      const started = await startRuntime(session, {
        onNotification: (message) => handleNotification(session, message),
        onRequest: (message) => handleServerRequest(session, message),
      }, executionFence.handle);
      if (!started.ok) return started;
      const runtime = started.runtime;
      runtimeMap.set(session, runtime);
      let thread;
      try {
        thread = await runtime.rpc.request(
          'thread/start',
          threadParams(session),
          { timeoutMs: requestTimeoutMs },
        );
      } catch (error) {
        const termination = await runtime.rpc.close().catch(() => null);
        runtimeMap.delete(session);
        return failure(
          'unavailable',
          'thread_start_failed',
          `thread/start failed: ${safeMessage(error)}`,
          {
            session,
            audit: {
              argv: runtime.argv,
              envKeys: runtime.envKeys,
              termination,
            },
          },
        );
      }
      const verified = verifyThreadResponse(thread, session);
      if (!verified.ok) {
        const termination = await runtime.rpc.close().catch(() => null);
        runtimeMap.delete(session);
        return {
          ...verified,
          session,
          audit: {
            argv: runtime.argv,
            envKeys: runtime.envKeys,
            thread,
            termination,
          },
        };
      }
      session.officialRef = verified.result.thread.id;
      session.modelProvider = verified.result.modelProvider;
      session.status = 'ready';
      session.audit.push({
        operation: 'thread/start',
        argv: runtime.argv,
        envKeys: runtime.envKeys,
        result: verified.result,
        at: nowIso(),
      });
      return success('ready', {
        result: verified.result,
        session,
        audit: session.audit.at(-1),
      });
    },

    async resumeSession(session, expected = {}) {
      const verifiedSession = await verifySession(session, expected);
      if (!verifiedSession.ok) return verifiedSession;
      const launchFence = await validateLaunchFence(
        expected.executionFence
          || executionFenceHandles.get(session)
          || options.executionFence
          || null,
        {
          workspaceRoot: session.cwd,
          writeScope: session.writeScope || [],
          userId: session.userId,
          grantVersion: session.grantVersion,
          allowInjectedOmission: true,
        },
      );
      if (!launchFence.ok) return launchFence;
      const liveFenceRecord = executionFenceRecord(launchFence.handle);
      if (
        session.executionFenceBinding
        && (
          !liveFenceRecord
          || collabConstraintsDigest(liveFenceRecord)
            !== session.executionFenceBinding.digest
        )
      ) {
        return failure(
          'capability_unavailable',
          'execution_fence_mismatch',
          'live execution fence does not match the persisted session binding',
        );
      }
      if (launchFence.handle && !executionFenceHandles.has(session)) {
        executionFenceHandles.set(session, launchFence.handle);
      }
      if (launchFence.handle) {
        defineRuntimeField(session, 'runtimeExecutionFence', launchFence.handle);
      }
      if (!session.officialRef) {
        session.historyRefs ||= [];
        session.rebuiltFrom ||= session.historyRefs.at(-1) || null;
        return success('rebuild_required', {
          mode: 'rebuild',
          reason: 'native official session reference is unavailable',
          session,
        });
      }
      let runtime = sessionRuntime(session);
      if (runtime && !session.closed) {
        if (!state.openSessions.includes(session)) state.openSessions.push(session);
        return success('resumed', {
          mode: 'native',
          result: {
            thread: { id: session.officialRef },
            model: session.model,
            reasoningEffort: session.effort,
            cwd: session.cwd,
            activePermissionProfile: { id: session.permissionProfile },
            modelProvider: session.modelProvider,
            approvalPolicy: threadParams(session).approvalPolicy,
            approvalsReviewer: threadParams(session).approvalsReviewer,
          },
          session,
          evidenceRef: session.capabilityBinding?.evidenceRef || null,
          historyMode: 'native_resumed',
        });
      }
      runtime = null;
      const started = await startRuntime(session, {
        onNotification: (message) => handleNotification(session, message),
        onRequest: (message) => handleServerRequest(session, message),
      }, launchFence.handle);
      if (!started.ok) return started;
      runtime = started.runtime;
      runtimeMap.set(session, runtime);
      let resumed;
      try {
        resumed = await runtime.rpc.request(
          'thread/resume',
          threadParams(session, session.officialRef),
          { timeoutMs: requestTimeoutMs },
        );
      } catch (error) {
        const termination = await runtime.rpc.close().catch(() => null);
        runtimeMap.delete(session);
        return failure(
          'capability_unavailable',
          'native_resume_unavailable',
          `thread/resume failed: ${safeMessage(error)}`,
          {
            session,
            audit: {
              argv: runtime.argv,
              envKeys: runtime.envKeys,
              termination,
            },
          },
        );
      }
      const verified = verifyThreadResponse(resumed, session);
      if (!verified.ok) {
        const termination = await runtime.rpc.close().catch(() => null);
        runtimeMap.delete(session);
        return {
          ...verified,
          session,
          audit: {
            argv: runtime.argv,
            envKeys: runtime.envKeys,
            thread: resumed,
            termination,
          },
        };
      }
      session.closed = false;
      session.status = 'ready';
      session.historyMode = 'native_resumed';
      if (!state.openSessions.includes(session)) state.openSessions.push(session);
      session.audit.push({
        operation: 'thread/resume',
        argv: runtime.argv,
        envKeys: runtime.envKeys,
        result: verified.result,
        at: nowIso(),
      });
      return success('resumed', {
        mode: 'native',
        result: verified.result,
        session,
        evidenceRef: session.capabilityBinding?.evidenceRef || null,
        historyMode: 'native_resumed',
        audit: session.audit.at(-1),
      });
    },

    async startTurn(session, rawInput) {
      const verifiedSession = await verifySession(session);
      if (!verifiedSession.ok) return verifiedSession;
      if (session.activeTurn) {
        return failure('invalid_request', 'turn_in_progress', 'session already has an active turn');
      }
      const normalized = normalizeTurnInput(rawInput);
      if (!normalized.ok) return normalized;
      if (rawInput.role !== undefined && rawInput.role !== session.role) {
        return failure(
          'user_constraint_violation',
          'user_constraint_violation',
          'turn input cannot override the managed role',
        );
      }
      const legacy = legacyPermissionFields(rawInput);
      if (legacy.length) {
        return failure(
          'unavailable',
          'unsupported_legacy_permission',
          `legacy permission fields are unavailable: ${legacy.join(', ')}`,
        );
      }
      const runtime = sessionRuntime(session);
      if (!runtime || session.closed) {
        return failure(
          'capability_unavailable',
          'native_resume_required',
          'session has no live app-server process; call resumeSession first',
        );
      }
      const prompt = buildTurnPrompt(normalized.input, session);
      const turn = {
        adapterId: 'codex',
        turnId: normalized.input.turnId,
        sessionId: session.relaySessionId,
        officialRef: session.officialRef,
        officialTurnId: null,
        status: 'running',
        events: [],
        result: null,
        permissionRequests: [],
        grantVersion: session.grantVersion,
        terminal: null,
        startedAt: nowIso(),
        audit: {
          argv: runtime.argv,
          cwd: session.cwd,
          envKeys: runtime.envKeys,
          promptSha256: digestText(prompt),
          resumed: Boolean(session.officialRef),
        },
      };
      defineRuntimeField(turn, 'completion', deferred());
      defineRuntimeField(turn, 'permissionGate', deferred());
      defineRuntimeField(turn, 'finalReceipt', null);
      defineRuntimeField(turn, 'pushedToSession', false);
      observations.bind(turn);
      session.activeTurn = turn;
      runtime.currentTurn = turn;
      let response;
      try {
        response = await runtime.rpc.request(
          'turn/start',
          turnParams(session, prompt),
          { timeoutMs: requestTimeoutMs },
        );
      } catch (error) {
        const closeEvidence = await runtime.rpc.close().catch(() => null);
        session.closed = true;
        session.status = 'effect_unknown';
        session.activeTurn = null;
        runtime.currentTurn = null;
        turn.status = 'effect_unknown';
        return failure(
          'effect_unknown',
          'turn_start_unknown',
          `turn/start outcome is unknown: ${safeMessage(error)}`,
          {
            turn,
            audit: {
              ...turn.audit,
              termination: closeEvidence,
            },
          },
        );
      }
      if (
        typeof response?.turn?.id !== 'string'
        || response.turn.id.trim() === ''
      ) {
        session.activeTurn = null;
        runtime.currentTurn = null;
        turn.status = 'error';
        return failure(
          'error',
          'invalid_official_response',
          'turn/start response is missing turn.id',
          { turn },
        );
      }
      turn.officialTurnId = response.turn.id;
      turn.officialRef = session.officialRef;
      addEvent(turn, 'session', {
        officialRef: session.officialRef,
        officialTurnId: turn.officialTurnId,
      }, response, 'turn/start');
      flushPendingNotifications(session);
      if (turn.terminal) {
        return completeTurn(session, turn);
      }
      if (turn.permissionRequests.length > 0) {
        turn.status = 'permission_required';
        return success('permission_required', {
          result: null,
          session,
          turn,
          events: turn.events,
          // Keep all events, but issue only the head of the approval queue.
          permissionRequests: turn.permissionRequests.slice(0, 1),
          callRef: turn.callRef,
          audit: turn.audit,
        });
      }
      let signal;
      try {
        signal = await waitForTurn(turn, turnTimeoutMs);
      } catch (error) {
        const closeEvidence = await runtime.rpc.close().catch(() => null);
        session.closed = true;
        session.status = 'effect_unknown';
        session.activeTurn = null;
        runtime.currentTurn = null;
        turn.status = 'effect_unknown';
        return failure(
          'effect_unknown',
          'turn_timeout',
          safeMessage(error),
          { session, turn, events: turn.events, audit: turn.audit },
        );
      }
      if (signal.type === 'permission') {
        turn.status = 'permission_required';
        return success('permission_required', {
          result: null,
          session,
          turn,
          events: turn.events,
          permissionRequests: turn.permissionRequests.slice(0, 1),
          callRef: turn.callRef,
          audit: turn.audit,
        });
      }
      return completeTurn(session, turn);
    },

    async readEvents(turn, cursor = 0, recovery = null) {
      if (!turn || !Array.isArray(turn.events)) {
        return failure('invalid_request', 'invalid_request', 'turn is missing its event log');
      }
      const events = recoveryEventWindow(turn.events, cursor, recovery);
      const nextCursor = recoveryNextCursor(events, cursor);
      return success('events', {
        result: { events, nextCursor },
        events,
        nextCursor,
      });
    },

    async respondPermission(request, decision = {}) {
      if (!request || request.type !== 'permission_request') {
        return failure(
          'invalid_request',
          'invalid_request',
          'official permission request is required',
        );
      }
      if (
        decision.trustedChannel !== true
        || decision.actor?.kind !== 'user'
        || decision.actor?.authenticated !== true
      ) {
        return failure(
          'unauthorized',
          'unauthorized',
          'only the trusted user channel may answer permissions',
        );
      }
      if (!['allow', 'deny'].includes(decision.decision)) {
        return failure(
          'invalid_request',
          'invalid_request',
          'permission decision must be allow or deny',
        );
      }
      const officialRequestId = request.data?.officialRequestId;
      if (!officialRequestId) {
        return failure(
          'invalid_request',
          'unknown_official_request',
          'official permission request id is missing',
        );
      }
      let located = null;
      for (const session of state.openSessions || []) {
        const runtime = sessionRuntime(session);
        // RPC IDs are scoped to a single app-server process.
        const pending = runtime?.pendingPermissions.get(requestKey(request.data.officialRequestRawId));
        if (pending?.event === request) {
          located = pending;
          break;
        }
      }
      if (!located) {
        return failure(
          'invalid_request',
          'unknown_official_request',
          'permission request did not originate from a managed adapter event stream',
        );
      }
      const { session, turn } = located;
      if (
        typeof decision.turnId !== 'string'
        || typeof decision.approvalId !== 'string'
        || typeof decision.actionDigest !== 'string'
        || !Number.isInteger(decision.grantVersion)
        || !Number.isFinite(decision.expiresAt)
      ) {
        return failure(
          'invalid_request',
          'invalid_request',
          'permission response requires turnId, approvalId, actionDigest, grantVersion, and expiresAt',
        );
      }
      if (decision.actor.id !== session.userId) {
        return failure(
          'unauthorized',
          'unauthorized',
          'permission user does not own the managed session',
        );
      }
      if (Date.now() >= decision.expiresAt) {
        return failure('paused', 'approval_expired', 'permission approval expired');
      }
      const approval = session.permissionApprovals.find(
        (item) => item.approvalId === decision.approvalId,
      );
      if (!approval) {
        return failure(
          'invalid_request',
          'unknown_approval',
          'pending approval is not bound to this session',
        );
      }
      if (approval.usedAt) {
        return failure(
          'invalid_request',
          'approval_consumed',
          'pending approval was already consumed',
        );
      }
      if (
        approval.userId !== decision.actor.id
        || approval.officialRequestId !== officialRequestId
        || (approval.adapterId !== undefined && approval.adapterId !== 'codex')
        || (
          approval.participantId !== undefined
          && approval.participantId !== session.participantId
        )
        || approval.turnId !== decision.turnId
        || approval.actionDigest !== decision.actionDigest
        || approval.grantVersion !== decision.grantVersion
        || approval.expiresAt !== decision.expiresAt
      ) {
        return failure(
          'invalid_request',
          'approval_mismatch',
          'permission decision does not match pending approval',
        );
      }
      if (
        decision.turnId !== turn.turnId
        || request.turnId !== turn.turnId
        || request.data.params.turnId !== turn.officialTurnId
      ) {
        return failure(
          'stale_turn',
          'stale_turn',
          'permission decision belongs to another turn',
        );
      }
      if (decision.grantVersion !== located.grantVersion) {
        return failure('stale_turn', 'grant_version_changed', 'permission grantVersion is stale');
      }
      if (decision.actionDigest !== located.actionDigest) {
        return failure(
          'invalid_request',
          'action_changed',
          'permission action changed after approval',
        );
      }
      if (
        decision.providerActionDigest !== undefined
        && decision.providerActionDigest !== located.event.data.providerActionDigest
      ) {
        return failure(
          'invalid_request',
          'action_changed',
          'provider permission action changed after approval',
        );
      }
      if (request.respondedAt || located.respondedAt) {
        return failure(
          'invalid_request',
          'approval_consumed',
          'permission request was already answered',
        );
      }
      const runtime = sessionRuntime(session);
      const authorizationChannelUnavailable = () => (
        !runtime
        || session.closed === true
        || runtime.rpc?.getEvidence?.().exited === true
        || turn.terminal !== null
      );
      if (authorizationChannelUnavailable()) {
        return failure(
          'error',
          'provider_terminal_before_authorization',
          'Codex app-server turn or transport was already terminal before authorization',
          {
            session,
            turn,
            transport: runtime?.rpc?.getEvidence?.() || null,
          },
        );
      }
      if (session.permissionApprovalConsumer) {
        const consumed = await session.permissionApprovalConsumer(decision);
        if (!consumed?.ok) return consumed;
      }
      if (authorizationChannelUnavailable()) {
        return failure(
          'error',
          'provider_terminal_before_authorization',
          'Codex app-server became terminal before the permission response was written',
          {
            session,
            turn,
            transport: runtime?.rpc?.getEvidence?.() || null,
          },
        );
      }
      located.respondedAt = nowIso();
      located.event.respondedAt = located.respondedAt;
      request.respondedAt = located.respondedAt;
      request.decision = decision.decision;
      const offset = turn.events.length;
      // The peer can issue its next request before the local write callback.
      turn.permissionGate = deferred();
      const queued = turn.permissionRequests.find((item) => !item.respondedAt);
      if (queued) turn.permissionGate.resolve(queued);
      try {
        await runtime.rpc.respond(
          located.officialRequestRawId,
          permissionPayload(located, decision),
        );
        if (authorizationChannelUnavailable()) {
          throw new Error('Codex turn or transport ended before permission delivery was confirmed');
        }
        addEvent(turn, 'authorization_ack', {
          officialRequestId,
          approvalId: decision.approvalId,
          runId: approval.runId,
          nodeId: approval.nodeId,
          turnId: turn.turnId,
          sessionId: turn.sessionId,
          participantId: approval.participantId,
          decision: decision.decision,
          actionDigest: decision.actionDigest,
          providerActionDigest: located.event.data.providerActionDigest,
          grantVersion: decision.grantVersion,
          expiresAt: decision.expiresAt,
        }, { accepted: true }, 'relay/authorization_ack');
      } catch (error) {
        turn.status = 'effect_unknown';
        return failure(
          'effect_unknown',
          'permission_response_unknown',
          `permission response outcome is unknown: ${safeMessage(error)}`,
          { session, turn },
        );
      }
      approval.usedAt = nowIso();
      let signal;
      try {
        signal = await waitForTurn(turn, continuationTimeoutMs);
      } catch (error) {
        const closeEvidence = await runtime.rpc.close().catch(() => null);
        session.closed = true;
        session.status = 'effect_unknown';
        session.activeTurn = null;
        runtime.currentTurn = null;
        turn.status = 'effect_unknown';
        return failure(
          'effect_unknown',
          'effect_unknown',
          safeMessage(error),
          {
            session,
            turn,
            audit: {
              process: runtime.rpc.getEvidence(),
              close: closeEvidence,
            },
          },
        );
      }
      if (signal.type === 'permission') {
        turn.status = 'permission_required';
        return success('permission_required', {
          result: null,
          session,
          turn,
          events: turn.events,
          permissionRequests: [signal.permission],
          callRef: turn.callRef,
          audit: turn.audit,
        });
      }
      const terminal = signal.terminal;
      turn.continuationRequestId = officialRequestId;
      turn.continuationTermination = terminal;
      const receipt = completeTurn(
        session,
        turn,
        decision.decision === 'deny' ? 'deny' : null,
      );
      const continuedEvents = turn.events.slice(offset);
      return {
        ...receipt,
        status: !receipt.ok ? 'effect_unknown' : decision.decision === 'deny' ? 'denied' : 'resumed',
        officialRequestId,
        decision: decision.decision,
        termination: {
          requested: true,
          resolved: Boolean(located.resolvedAt),
          resolvedAt: located.resolvedAt || null,
          terminalStatus: terminal.status,
        },
        events: continuedEvents,
      };
    },

    probeTurn: observations.probeTurn,

    async cancelTurn(turn) {
      if (!turn || turn.adapterId !== 'codex') {
        return failure('invalid_request', 'invalid_request', 'turn belongs to another adapter');
      }
      const session = (state.openSessions || []).find(
        (item) => item.turns.includes(turn) || item.activeTurn === turn,
      );
      if (!session) {
        return failure(
          'invalid_request',
          'unknown_turn',
          'turn is not bound to an open adapter session',
        );
      }
      if (turn.status === 'completed' || turn.terminal?.status === 'completed') {
        return success('already_terminated', {
          result: turn.result,
          session,
          turn,
        });
      }
      if (turn.terminal?.status === 'interrupted' || turn.status === 'cancelled') {
        return success('cancelled', {
          result: null,
          session,
          turn,
          termination: {
            requested: true,
            terminalStatus: 'interrupted',
            turnId: turn.officialTurnId,
            threadId: session.officialRef,
          },
        });
      }
      const runtime = sessionRuntime(session);
      if (!runtime || !turn.officialTurnId) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'turn has no live official reference for cancellation',
          { session, turn },
        );
      }
      let requestResult;
      try {
        requestResult = await runtime.rpc.request(
          'turn/interrupt',
          {
            threadId: session.officialRef,
            turnId: turn.officialTurnId,
          },
          { timeoutMs: requestTimeoutMs },
        );
      } catch (error) {
        if (error?.code === 'rpc_timeout') {
          await retireTimedOutCancellation(session, turn, runtime, error);
        }
        return failure(
          'effect_unknown',
          'cancel_unknown',
          `turn/interrupt outcome is unknown: ${safeMessage(error)}`,
          { session, turn },
        );
      }
      let terminal;
      try {
        terminal = await withTimeout(
          turn.completion.promise,
          continuationTimeoutMs,
          'turn_timeout',
          `turn/interrupt did not produce a terminal event within ${continuationTimeoutMs}ms`,
        );
      } catch (error) {
        await retireTimedOutCancellation(session, turn, runtime, error);
        return failure(
          'effect_unknown',
          'effect_unknown',
          safeMessage(error),
          {
            session,
            turn,
            audit: turn.audit?.termination || null,
          },
        );
      }
      const resultWasCompleted = terminal.status === 'completed';
      completeTurn(session, turn);
      return success(
        resultWasCompleted ? 'already_terminated' : 'cancelled',
        {
          result: turn.result,
          session,
          turn,
          termination: {
            requested: true,
            requestResult,
            terminalStatus: terminal.status,
            turnId: turn.officialTurnId,
            threadId: session.officialRef,
            completed: terminal.status === 'completed',
          },
        },
      );
    },

    async closeSession(session) {
      if (!session || session.adapterId !== 'codex') {
        return failure('invalid_request', 'invalid_request', 'session belongs to another adapter');
      }
      if (session.closed === true) {
        return success('closed', {
          result: {
            officialRef: session.officialRef,
            persisted: Boolean(session.officialRef),
            termination: null,
          },
          session,
        });
      }
      const runtime = sessionRuntime(session);
      let cancellation = null;
      if (session.activeTurn) {
        cancellation = await adapter.cancelTurn(session.activeTurn);
      }
      const termination = runtime ? await runtime.rpc.close() : null;
      session.closed = true;
      session.status = 'closed';
      session.activeTurn = null;
      runtimeMap.delete(session);
      const index = (state.openSessions || []).indexOf(session);
      if (index >= 0) state.openSessions.splice(index, 1);
      return success('closed', {
        result: {
          officialRef: session.officialRef,
          persisted: Boolean(session.officialRef),
          termination,
          cancellation,
        },
        session,
        termination,
      });
    },
  };

  state.openSessions = [];
  const originalOpenSession = adapter.openSession;
  adapter.openSession = async (context = {}) => {
    const opened = await originalOpenSession(context);
    if (opened.ok && opened.session && !state.openSessions.includes(opened.session)) {
      state.openSessions.push(opened.session);
    }
    return opened;
  };
  const authority = Object.freeze({
    kind: 'codex-app-server',
    adapterId: adapter.adapterId,
    operations: Object.freeze([...(state.currentCapability?.operations || [])]),
  });
  adapter.createRestrictedFacade = (allowedOperations) => {
    const facade = createAdapterCapabilityFacade(
      adapter,
      state.currentCapability,
      allowedOperations,
    );
    REGISTERED_CODEX_ADAPTERS.set(facade, Object.freeze({
      kind: authority.kind,
      adapterId: authority.adapterId,
      operations: Object.freeze([...new Set(allowedOperations)]),
    }));
    return facade;
  };
  const frozen = Object.freeze(adapter);
  REGISTERED_CODEX_ADAPTERS.set(frozen, authority);
  return frozen;
};

export const registeredCodexAppServerAdapterAuthority = (adapter) =>
  adapter && typeof adapter === 'object'
    ? REGISTERED_CODEX_ADAPTERS.get(adapter) || null
    : null;

export const createCodexAppServerAdapterFactory = createCodexAppServerAdapter;
export const codexAppServerAdapterRegistration = Object.freeze({
  adapterId: 'codex',
  transport: CODEX_APP_SERVER_TRANSPORT,
  matchesProfile(profile) {
    return profile?.transport === CODEX_APP_SERVER_TRANSPORT;
  },
  create(options = {}) {
    return createCodexAppServerAdapter(options);
  },
  register(registry, options = {}) {
    if (!registry || typeof registry.register !== 'function') {
      throw new TypeError('host registry with register(adapter) is required');
    }
    return registry.register(createCodexAppServerAdapter(options));
  },
});
