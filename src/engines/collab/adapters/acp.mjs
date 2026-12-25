import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTurnObservations, createTurnStartGuard } from './turn-observations.mjs';
import { createAdapterCapabilityFacade } from '../adapter-facade.mjs';
import {
  OBSERVABLE_ADAPTER_OPERATIONS,
  collabConstraintsDigest,
} from '../contract.mjs';
import {
  isTrustedCollabExecutionFence,
  validateCollabExecutionFenceHandle,
  validateCollabExecutionFenceObservation,
} from '../execution-fence.mjs';
import { ACP_JSONL_OPTIONS, createAcpStdioTransport } from './kimi-acp-stdio.mjs';
import {
  collabAdapterCapability,
  resolveAdapterBinary,
} from './registry.mjs';
import {
  recoveryEventWindow,
  recoveryNextCursor,
} from './recovery-window.mjs';
import { buildTurnPrompt } from './turn-prompt.mjs';

export const KIMI_ACP_ADAPTER_ID = 'kimi-code';
export const KIMI_ACP_TRANSPORT = 'kimi-acp-jsonl';
export const ACP_PROTOCOL_VERSION = 1;
export const KIMI_ACP_EXPECTED_VERSION = '2.9.1';
export const KIMI_ACP_DEFAULT_BINARY = 'kimi';
// Protocol identities are bound by the factory, never by the JSON profile.
const KIMI = {
  kind: 'kimi-acp', adapterId: KIMI_ACP_ADAPTER_ID, transportId: KIMI_ACP_TRANSPORT,
  agentName: 'Kimi Code CLI', version: KIMI_ACP_EXPECTED_VERSION,
  binary: KIMI_ACP_DEFAULT_BINARY, envKey: 'RELAY_KIMI_BIN',
};
const MINIMAX = {
  kind: 'minimax-acp', adapterId: 'minimax-code', transportId: 'minimax-acp-jsonl',
  agentName: 'minimax-code', version: '0.8.9', binary: 'mcode', envKey: 'RELAY_MCODE_BIN',
};
// dsh's ACP service reports its own version, distinct from the CLI release.
const DSH = {
  kind: 'dsh-acp', adapterId: 'dsh', transportId: 'dsh-acp-jsonl',
  agentName: 'deepseek-harness-acp', version: '0.0.1', binary: 'dsh', envKey: 'RELAY_DSH_BIN',
};
const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000;
const MAX_CONTROL_TIMEOUT_MS = 5 * 60_000;
const MAX_PROMPT_TIMEOUT_MS = 4 * 60 * 60_000;
const REGISTERED_ACP_ADAPTERS = new WeakMap();

const REVERSE_DENIED_METHODS = new Set([
  'fs/read_text_file',
  'fs/write_text_file',
  'terminal/create',
  'terminal/output',
  'terminal/release',
  'terminal/kill',
  'terminal/wait_for_exit',
]);

const clone = (value) => (
  value === undefined ? undefined : structuredClone(value)
);

const safeMessage = (error) =>
  String(error?.message || error || 'ACP operation failed')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(sk|ak)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .slice(0, 500);

const errorCode = (error) =>
  error?.rpcCode
  || (error?.code === 'rpc_error' && error.details?.code)
  || error?.code
  || (
    Number.isInteger(error?.data?.code)
      ? error.data.code
      : null
  );

const isTimeout = (error) =>
  errorCode(error) === 'rpc_timeout'
  || /time(?:d)?\s*out|timeout/i.test(safeMessage(error));

const boundedTimeout = (value, fallback, maximum) =>
  Number.isSafeInteger(value) && value > 0
    ? Math.min(value, maximum)
    : fallback;

const rpcError = (rpcCode, message) => {
  const error = new Error(message);
  error.rpcCode = rpcCode;
  return error;
};

const capabilityError = (code, message) => {
  const error = new Error(message);
  error.adapterCode = code;
  error.capabilityFailure = true;
  return error;
};

const success = (status, details = {}) => ({
  ok: true,
  status,
  result: details.result ?? null,
  session: details.session ?? null,
  turn: details.turn ?? null,
  ...details,
});

const failure = (status, code, message, details = {}) => ({
  ok: false,
  status,
  code,
  message,
  details: details.details ?? null,
  result: details.result ?? null,
  session: details.session ?? null,
  turn: details.turn ?? null,
  ...details,
});

const authenticationStatus = (authentication) => {
  if (typeof authentication === 'string') {
    return authentication.trim().toLowerCase();
  }
  return String(authentication?.status || '').trim().toLowerCase();
};

const resolveCwd = async (cwd) => {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new Error('session cwd must be an absolute path');
  }
  const actual = await realpath(cwd);
  const metadata = await stat(actual);
  if (!metadata.isDirectory()) {
    throw new Error('session cwd must be a directory');
  }
  return actual;
};

const createPrivateProbeWorkspace = async (baseDir, binaryName) => {
  const root = path.resolve(
    typeof baseDir === 'string' && baseDir.trim() !== ''
      ? baseDir
      : tmpdir(),
  );
  const created = await mkdtemp(path.join(root, `relay-${binaryName}-probe-`));
  await chmod(created, 0o700);
  const actual = await realpath(created);
  const metadata = await lstat(actual);
  if (
    metadata.isSymbolicLink()
    || !metadata.isDirectory()
    || (metadata.mode & 0o777) !== 0o700
    || (
      typeof process.getuid === 'function'
      && metadata.uid !== process.getuid()
    )
  ) {
    throw new Error('ACP probe scratch directory is not private');
  }
  if ((await readdir(actual)).length !== 0) {
    throw new Error('ACP probe scratch directory is not empty');
  }
  return actual;
};

const expectedCwdMatches = async (session, expectedCwd) => {
  if (!expectedCwd) return true;
  const actual = await resolveCwd(expectedCwd).catch(() => null);
  return actual === session.cwd;
};

const validateInput = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return 'turn input must be an object';
  }
  if (typeof input.turnId !== 'string' || input.turnId.trim() === '') {
    return 'turn input requires turnId';
  }
  if (input.messages !== undefined && !Array.isArray(input.messages)) {
    return 'turn input messages must be an array';
  }
  if (input.inputRefs !== undefined && !Array.isArray(input.inputRefs)) {
    return 'turn input inputRefs must be an array';
  }
  if (Object.hasOwn(input, 'instructions')) {
    return 'turn input cannot carry instructions';
  }
  for (const [index, message] of (input.messages || []).entries()) {
    if (
      !message
      || typeof message !== 'object'
      || Array.isArray(message)
      || typeof message.body !== 'string'
    ) {
      return `turn input messages[${index}] must contain a string body`;
    }
  }
  return null;
};

const flattenSelectOptions = (options) => {
  if (!Array.isArray(options)) return [];
  return options.flatMap((item) => (
    Array.isArray(item?.options)
      ? item.options
      : [item]
  )).filter((item) => (
    item
    && typeof item.value === 'string'
    && item.value.trim() !== ''
  ));
};

const parseModelConfig = (configOptions) => {
  if (!Array.isArray(configOptions)) {
    return {
      ok: false,
      message: 'ACP session did not return configOptions',
    };
  }
  const option = configOptions.find((candidate) => (
    candidate?.category === 'model'
    || String(candidate?.id || '').toLowerCase() === 'model'
  ));
  if (!option || option.type !== 'select') {
    return {
      ok: false,
      message: 'ACP session did not expose a model select option',
    };
  }
  const options = flattenSelectOptions(option.options);
  const models = options.map((item) => item.value);
  if (models.length === 0 || new Set(models).size !== models.length) {
    return {
      ok: false,
      message: 'ACP model configOptions must contain a non-empty unique option list',
    };
  }
  if (typeof option.currentValue !== 'string' || !models.includes(option.currentValue)) {
    return {
      ok: false,
      message: 'ACP model configOptions currentValue is not selectable',
    };
  }
  return {
    ok: true,
    option,
    models,
    currentModel: option.currentValue,
    evidenceRef: `acp-config:${collabConstraintsDigest(option)}`,
  };
};

const contentText = (content) =>
  content?.type === 'text' && typeof content.text === 'string'
    ? content.text
    : '';

const createSignal = () => {
  const waiters = new Set();
  return {
    wait() {
      return new Promise((resolve) => {
        waiters.add(resolve);
      });
    },
    signal() {
      const pending = [...waiters];
      waiters.clear();
      for (const resolve of pending) resolve();
    },
  };
};

const receiptFromOutcome = (outcome, session, turn) => {
  if (outcome.ok) {
    return success(outcome.status, {
      result: outcome.result ?? null,
      session,
      turn,
      events: turn?.events || [],
      ...(outcome.details || {}),
    });
  }
  return failure(outcome.status, outcome.code, outcome.message, {
    details: outcome.details ?? null,
    result: outcome.result ?? null,
    session,
    turn,
    events: turn?.events || [],
    ...(outcome.sideEffect ? { sideEffect: outcome.sideEffect } : {}),
  });
};

/**
 * Creates a provider-bound ACP adapter over an injected JSONL JSON-RPC transport.
 *
 * The transport factory receives onRequest, onNotification, and
 * onProtocolError and must return request, notify, and close functions. This
 * module deliberately owns no process launch, JSONL parser, credentials, or
 * file/terminal execution.
 */
const createAcpAdapter = (peer, options = {}) => {
  const { adapterId, transportId } = peer;
  const profile = options.profile || {};
  const injectedTransportFactory = typeof options.transportFactory === 'function'
    ? options.transportFactory
    : null;
  const removeProbeWorkspace = typeof options.removeProbeWorkspace === 'function'
    ? options.removeProbeWorkspace
    : (directory) => rm(directory, { recursive: true, force: true });
  const binary = resolveAdapterBinary({
    binary: options.binary,
    envKey: peer.envKey,
    command: peer.binary,
  });
  const authentication = profile.authentication || { status: 'unverified' };
  const verified = (
    profile.verified === true
    && ['authenticated', 'ready', 'ok'].includes(authenticationStatus(authentication))
  );
  const version = String(profile.version || options.version || peer.version);
  const expectedVersion = String(
    options.expectedVersion
    || profile.version
    || peer.version,
  );
  const evidenceRef = String(
    profile.evidenceRef
    || `unverified:${adapterId}:${version}:initialize`,
  );
  const controlTimeoutMs = boundedTimeout(
    options.controlTimeoutMs ?? options.requestTimeoutMs,
    DEFAULT_CONTROL_TIMEOUT_MS,
    MAX_CONTROL_TIMEOUT_MS,
  );
  const promptTimeoutMs = boundedTimeout(
    options.promptTimeoutMs,
    DEFAULT_PROMPT_TIMEOUT_MS,
    MAX_PROMPT_TIMEOUT_MS,
  );
  const capabilityResult = collabAdapterCapability(
    adapterId,
    {
      version,
      verified,
      evidenceRef,
      authentication,
      operations: [...OBSERVABLE_ADAPTER_OPERATIONS],
      transport: transportId,
      supportsEffort: false,
    },
    {
      version,
      evidenceRef,
      operations: [...OBSERVABLE_ADAPTER_OPERATIONS],
      transport: transportId,
      supportsEffort: false,
    },
  );
  if (!capabilityResult.ok) {
    throw new TypeError(
      capabilityResult.receipt?.error?.message
      || 'invalid ACP capability profile',
    );
  }

  let capability = capabilityResult.capability;
  let capabilityErrorValue = verified
    ? null
    : failure(
        'capability_unavailable',
        'capability_unavailable',
        `${adapterId}: capability is not verified for this installation`,
      );
  let transport = null;
  let transportPromise = null;
  let initialized = false;
  let initializePromise = null;
  let initializeResult = null;
  let verifiedWorkspaceRoot = options.workspaceRoot || profile.workspaceRoot || null;
  let protocolFailure = null;
  let transportGeneration = 0;
  let activeTransportGeneration = null;
  let transportFenceBinding = null;
  let pendingTransportFenceBinding = null;
  const observations = createTurnObservations();
  const sessions = new Map();
  const turns = new Map();
  const turnRuntime = new Map();
  const pendingPermissions = new Map();
  const usedApprovals = new Set();

  const revoked = (code, message, { onlyWithoutSessions = false } = {}) => {
    if (onlyWithoutSessions && sessions.size > 0) return;
    capability = {
      ...capability,
      verified: false,
      operations: ['probe'],
    };
    capabilityErrorValue = failure(
      'capability_unavailable',
      code || 'capability_unavailable',
      `${adapterId}: ${message}`,
    );
  };

  const requireReady = () => {
    if (!capability?.verified) {
      return capabilityErrorValue || failure(
        'capability_unavailable',
        'capability_unavailable',
        `${adapterId}: verified capability is not available`,
      );
    }
    return null;
  };

  // An ACP prompt can drive file, shell, and web tools inside the provider
  // process. Relay opens and drives a session only when code it controls
  // verifies that every such tool runs inside a Relay fence. The verifier is
  // supplied in code, so neither a profile nor the Host configuration can
  // assert it.
  const toolIsolationVerifier = typeof options.toolIsolation?.verify === 'function'
    ? options.toolIsolation.verify
    : null;

  const isolationFailure = (operation, reason) => failure(
    'capability_unavailable',
    'tool_isolation_unavailable',
    `${adapterId}: ${operation} is unavailable because tool execution has no verified Relay isolation`,
    {
      details: {
        operation,
        requirement: 'ACP reverse fs and terminal handlers must route every tool action through the Relay execution fence, with no local fallback for automatic web, hooks, MCP, plugins, or file tools',
        reason,
      },
    },
  );

  const requireToolIsolation = async (operation, scope) => {
    if (!toolIsolationVerifier) {
      return isolationFailure(operation, 'no tool isolation verifier is installed');
    }
    let evidence = null;
    try {
      evidence = await toolIsolationVerifier({ operation, ...scope });
    } catch (error) {
      return isolationFailure(operation, safeMessage(error));
    }
    if (evidence?.ok !== true) {
      return isolationFailure(
        operation,
        evidence?.message || 'the tool isolation verifier did not confirm isolation',
      );
    }
    if (typeof evidence.evidenceRef !== 'string' || evidence.evidenceRef.trim() === '') {
      return isolationFailure(operation, 'the tool isolation verifier returned no evidence reference');
    }
    return null;
  };

  const transportFailure = (error, operation, { prompt = false } = {}) => {
    if (error?.adapterCode === 'execution_fence_mismatch') {
      return failure(
        'capability_unavailable',
        'execution_fence_mismatch',
        `${adapterId}: ${safeMessage(error)}`,
      );
    }
    if (prompt) {
      return failure(
        'effect_unknown',
        isTimeout(error) ? 'turn_timeout' : 'turn_failed',
        `${adapterId}: ${operation} failed with ${safeMessage(error)}`,
        {
          details: {
            rpcCode: errorCode(error),
          },
          sideEffect: 'unknown',
        },
      );
    }
    if (errorCode(error) === -32000) {
      return failure(
        'capability_unavailable',
        'provider_unavailable',
        `${adapterId}: ACP provider authentication or model configuration is unavailable`,
        {
          details: {
            rpcCode: -32000,
          },
        },
      );
    }
    if (errorCode(error) === -32601) {
      return failure(
        'capability_unavailable',
        'capability_unsupported',
        `${adapterId}: ${operation} is not supported by this official ACP surface`,
        {
          details: {
            rpcCode: -32601,
          },
        },
      );
    }
    if (isTimeout(error)) {
      return failure(
        'error',
        'timeout',
        `${adapterId}: ${operation} timed out`,
        {
          details: {
            rpcCode: errorCode(error),
          },
        },
      );
    }
    return failure(
      'error',
      error?.adapterCode || 'rpc_error',
      `${adapterId}: ${operation} failed with ${safeMessage(error)}`,
      {
        details: {
          rpcCode: errorCode(error),
        },
      },
    );
  };

  const validateInitialize = (response) => {
    if (!response || typeof response !== 'object') {
      throw capabilityError('initialize_invalid', 'initialize did not return an object');
    }
    if (response.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw capabilityError(
        'protocol_version_mismatch',
        `ACP protocol version ${response.protocolVersion ?? '(missing)'} does not match ${ACP_PROTOCOL_VERSION}`,
      );
    }
    if (
      typeof response.agentInfo?.name !== 'string'
      || typeof response.agentInfo?.version !== 'string'
    ) {
      throw capabilityError(
        'agent_identity_missing',
        'initialize did not identify the ACP agent and version',
      );
    }
    if (response.agentInfo.name !== peer.agentName) {
      throw capabilityError('agent_identity_mismatch', `${adapterId}: unexpected ACP agent identity`);
    }
    if (response.agentInfo.version !== expectedVersion) {
      throw capabilityError(
        'version_mismatch',
        `${adapterId} ${response.agentInfo.version} does not match measured version ${expectedVersion}`,
      );
    }
    const resume = response.agentCapabilities?.sessionCapabilities?.resume;
    const canResume = resume && typeof resume === 'object' && !Array.isArray(resume);
    if (peer === DSH ? !canResume : response.agentCapabilities?.loadSession !== true) {
      throw capabilityError(
        'native_load_unsupported',
        peer === DSH ? 'dsh did not advertise session/resume' : 'ACP did not advertise native session loading',
      );
    }
  };

  const fenceBindingFor = (fenceCheck) => ({
    fence: fenceCheck.fence || null,
    identityDigest: fenceCheck.identity
      ? collabConstraintsDigest(fenceCheck.identity)
      : null,
    expectedObservation: fenceCheck.expectedObservation || null,
    observationDigest: fenceCheck.expectedObservation
      ? collabConstraintsDigest(fenceCheck.expectedObservation)
      : null,
  });

  const sameFenceBinding = (left, right) => (
    left?.fence === right?.fence
    && left?.identityDigest === right?.identityDigest
    && left?.observationDigest === right?.observationDigest
  );

  const fenceBindingMismatch = () => capabilityError(
    'execution_fence_mismatch',
    'ACP transport is already bound to a different validated execution fence',
  );

  const clearTransportGeneration = ({ invalidateSessions = false } = {}) => {
    activeTransportGeneration = null;
    transportFenceBinding = null;
    pendingTransportFenceBinding = null;
    transport = null;
    transportPromise = null;
    initialized = false;
    initializePromise = null;
    initializeResult = null;
    protocolFailure = null;
    pendingPermissions.clear();
    usedApprovals.clear();
    turns.clear();
    turnRuntime.clear();
    if (invalidateSessions) {
      for (const session of sessions.values()) {
        session.status = 'effect_unknown';
        session.closed = true;
        session.activeTurn = null;
      }
      sessions.clear();
    }
  };

  const createTransport = async ({
    cwd = verifiedWorkspaceRoot || options.workspaceRoot,
    purpose = 'session',
    fenceCheck = { fence: null, identity: null },
    generation = null,
  } = {}) => {
    const executionFence = fenceCheck.fence || null;
    if (!injectedTransportFactory && !executionFence) {
      throw capabilityError(
        'execution_fence_required',
        'a trusted execution fence is required before provider launch',
      );
    }
    const transportFactory = injectedTransportFactory || ((handlers) =>
      createAcpStdioTransport({
        ...handlers,
        binary,
        cwd,
        env: options.env,
        executionFence,
        maxLineBytes: options.maxLineBytes,
        maxStderrBytes: options.maxStderrBytes,
        requestTimeoutMs: controlTimeoutMs,
        closeTimeoutMs: options.closeTimeoutMs,
        maxPendingNotifications: options.maxPendingNotifications,
      }));
    const probe = purpose === 'probe';
    const candidate = await transportFactory({
      ...ACP_JSONL_OPTIONS,
      onRequest: probe
        ? async () => {
            throw rpcError(
              -32601,
              'reverse requests are unavailable during the ephemeral probe',
            );
          }
        : async (message) => {
            if (generation !== activeTransportGeneration) {
              throw rpcError(
                -32000,
                'stale ACP transport generation',
              );
            }
            return handleRequest(message);
          },
      onNotification: probe
        ? async () => ({ ok: true, status: 'probe_ignored' })
        : async (message) => {
            if (generation !== activeTransportGeneration) {
              return {
                ok: true,
                status: 'stale_transport_generation',
              };
            }
            return handleNotification(message);
          },
      onProtocolError: probe
        ? () => {}
        : (error) => {
            if (generation !== activeTransportGeneration) return;
            handleProtocolError(error);
          },
      onError: probe
        ? () => {}
        : (error) => {
            if (generation !== activeTransportGeneration) return;
            revoked('transport_error', safeMessage(error), {
              onlyWithoutSessions: true,
            });
          },
      cwd,
      purpose,
    });
    if (
      !candidate
      || typeof candidate.request !== 'function'
      || typeof candidate.notify !== 'function'
      || typeof candidate.respond !== 'function'
      || typeof candidate.close !== 'function'
    ) {
      await candidate?.close?.().catch?.(() => {});
      throw capabilityError(
        'transport_contract_invalid',
        'ACP transport must expose request, notify, respond, and close',
      );
    }
    return candidate;
  };

  const ensureTransport = async (fenceCheck) => {
    const requestedBinding = fenceBindingFor(fenceCheck);
    if (transport) {
      if (!sameFenceBinding(transportFenceBinding, requestedBinding)) {
        throw fenceBindingMismatch();
      }
      return transport;
    }
    if (protocolFailure) throw protocolFailure;
    if (transportPromise) {
      if (!sameFenceBinding(pendingTransportFenceBinding, requestedBinding)) {
        throw fenceBindingMismatch();
      }
      return transportPromise;
    }
    const generation = ++transportGeneration;
    activeTransportGeneration = generation;
    pendingTransportFenceBinding = requestedBinding;
    transportPromise = createTransport({
      fenceCheck,
      generation,
    });
    try {
      transport = await transportPromise;
      if (activeTransportGeneration !== generation) {
        await transport.close().catch(() => {});
        throw capabilityError(
          'transport_generation_stale',
          'ACP transport creation finished after its generation was invalidated',
        );
      }
      transportFenceBinding = requestedBinding;
      pendingTransportFenceBinding = null;
      return transport;
    } catch (error) {
      if (activeTransportGeneration === generation) {
        clearTransportGeneration();
      }
      throw error;
    }
  };

  const initializeTransport = async (rpc) => {
    const response = await rpc.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: {
          readTextFile: false,
          writeTextFile: false,
        },
        terminal: false,
        auth: {
          terminal: false,
        },
      },
      clientInfo: {
        name: 'relay-mcp',
        version: '2.1.3',
      },
    });
    validateInitialize(response);
    return response;
  };

  const ensureInitialized = async (fenceCheck) => {
    if (initialized) {
      await ensureTransport(fenceCheck);
      return initializeResult;
    }
    if (initializePromise) {
      await ensureTransport(fenceCheck);
      return initializePromise;
    }
    initializePromise = (async () => {
      const rpc = await ensureTransport(fenceCheck);
      const response = await initializeTransport(rpc);
      initializeResult = response;
      initialized = true;
      return response;
    })();
    try {
      return await initializePromise;
    } catch (error) {
      initializePromise = null;
      if (error?.capabilityFailure === true) {
        revoked(error.adapterCode, safeMessage(error), {
          onlyWithoutSessions: true,
        });
      }
      throw error;
    }
  };

  function handleProtocolError(error) {
    protocolFailure = new Error(`ACP transport protocol failure: ${safeMessage(error)}`);
    protocolFailure.rpcCode = errorCode(error) || 'protocol_error';
    revoked('transport_protocol_error', safeMessage(protocolFailure), {
      onlyWithoutSessions: true,
    });
  }

  const validateSession = (session, { allowTransportRotation = false } = {}) => {
    if (!session || session.adapterId !== adapterId) {
      return failure(
        'invalid_request',
        'invalid_request',
        'session belongs to another adapter',
      );
    }
    if (session.closed === true) {
      return failure(
        'invalid_request',
        'invalid_request',
        'session is closed',
      );
    }
    if (
      allowTransportRotation !== true
      && session.transportGeneration !== undefined
      && session.transportGeneration !== activeTransportGeneration
    ) {
      return failure(
        'effect_unknown',
        'transport_generation_changed',
        'session belongs to a retired ACP transport generation',
      );
    }
    return null;
  };

  const validateExecutionFence = async (context, cwd) => {
    const candidate = context.executionFence || null;
    if (!candidate && injectedTransportFactory) {
      return success('verified', {
        fence: null,
        identity: null,
      });
    }
    if (!candidate) {
      return failure(
        'capability_unavailable',
        'execution_fence_required',
        'a trusted execution fence is required before provider launch',
      );
    }
    if (!injectedTransportFactory) {
      if (!isTrustedCollabExecutionFence(candidate)) {
        return failure(
          'capability_unavailable',
          'execution_fence_required',
          'a trusted execution fence is required before provider launch',
        );
      }
      const checked = await validateCollabExecutionFenceHandle(candidate, {
        workspaceRoot: cwd,
        writeScope: context.writeScope || candidate.writeScope,
        userId: context.userId,
        grantVersion: context.grantVersion,
      });
      if (!checked.ok) {
        return failure(
          checked.status || 'capability_unavailable',
          checked.code || 'execution_fence_required',
          checked.message || 'execution fence validation failed',
        );
      }
      return success('verified', {
        fence: candidate,
        identity: checked.filesystemIdentity,
      expectedObservation: context.executionFenceObservation
        ? structuredClone(context.executionFenceObservation)
        : null,
      });
    }
    if (
      candidate.verified !== true
      || typeof candidate.workspaceRoot !== 'string'
      || !Array.isArray(candidate.writeScope)
    ) {
      return failure(
        'capability_unavailable',
        'execution_fence_required',
        'verified execution fence and writeScope are required',
      );
    }
    const fenceRoot = await realpath(candidate.workspaceRoot).catch(() => null);
    if (fenceRoot !== cwd) {
      return failure(
        'capability_unavailable',
        'execution_fence_mismatch',
        'execution fence root does not match the resolved session cwd',
      );
    }
    if (
      collabConstraintsDigest(candidate.writeScope)
      !== collabConstraintsDigest(context.writeScope || [])
    ) {
      return failure(
        'invalid_request',
        'write_scope_changed',
        'execution fence writeScope does not match the managed session',
      );
    }
    if (
      context.userId !== undefined
      && candidate.userId !== undefined
      && context.userId !== candidate.userId
    ) {
      return failure(
        'user_constraint_violation',
        'user_constraint_violation',
        'execution fence user does not match the managed session',
      );
    }
    if (
      context.grantVersion !== undefined
      && candidate.grantVersion !== undefined
      && context.grantVersion !== candidate.grantVersion
    ) {
      return failure(
        'capability_unavailable',
        'grant_version_changed',
        'execution fence grantVersion does not match the managed session',
      );
    }
    return success('verified', {
      fence: candidate,
      identity: Object.freeze({
        kind: 'injected',
        workspaceRoot: cwd,
      }),
      expectedObservation: context.executionFenceObservation
        ? structuredClone(context.executionFenceObservation)
        : null,
    });
  };

  const modelConfigFailure = (message) => failure(
    'capability_unavailable',
    'model_config_unavailable',
    `${adapterId}: ${message}`,
  );

  // MiniMax can inherit bypassPermissions from a desktop session. Never
  // send a prompt unless the provider has confirmed its interactive default.
  const permissionMode = (options) => {
    if (!Array.isArray(options)) return null;
    const modes = options.filter((item) => item?.id === 'permissionMode');
    return modes.length === 1 && modes[0].type === 'select' ? modes[0].currentValue : null;
  };

  const checkLiveSession = (live, session) => {
    if (!live || live.closed || live.transportGeneration !== activeTransportGeneration) {
      return modelConfigFailure('ACP session needs a confirmed native resume');
    }
    const keys = ['runId', 'relaySessionId', 'participantId', 'role', 'model', 'cwd', 'userId', 'grantVersion'];
    if (keys.some((key) => live[key] !== session[key])
        || collabConstraintsDigest(live.writeScope) !== collabConstraintsDigest(session.writeScope)) {
      return failure('invalid_request', 'configuration_mismatch', 'live ACP session binding changed');
    }
    if (live.activeTurn) {
      return failure('invalid_request', 'turn_in_progress', 'session already has an active turn');
    }
    const model = parseModelConfig(live.configOptions);
    if (!model.ok || model.currentModel !== session.model) {
      return modelConfigFailure('ACP model changed since session setup');
    }
    if (peer === MINIMAX && permissionMode(live.configOptions) !== 'default') {
      return modelConfigFailure('MiniMax permissionMode changed before prompt');
    }
    return null;
  };

  const selectModel = async (
    sessionId,
    configOptions,
    requestedModel,
    activeTransport = null,
    fenceCheck = null,
  ) => {
    const parsed = parseModelConfig(configOptions);
    if (!parsed.ok) return modelConfigFailure(parsed.message);
    const model = requestedModel || parsed.currentModel;
    if (!parsed.models.includes(model)) {
      return failure(
        'capability_unavailable',
        'capability_unsupported',
        `${adapterId}: requested model ${model} is not in the official configOptions`,
      );
    }
    let selectedOptions = configOptions;
    if (model !== parsed.currentModel) {
      const rpc = activeTransport || await ensureTransport(fenceCheck);
      const selected = await rpc.request('session/set_config_option', {
        sessionId,
        configId: parsed.option.id,
        value: model,
      });
      if (!Array.isArray(selected?.configOptions)) {
        return modelConfigFailure(
          'session/set_config_option did not return the resulting configOptions',
        );
      }
      const confirmed = parseModelConfig(selected.configOptions);
      if (!confirmed.ok || confirmed.currentModel !== model) {
        return modelConfigFailure(
          `session/set_config_option did not confirm model ${model}`,
        );
      }
      selectedOptions = selected.configOptions;
    }
    if (peer === MINIMAX && permissionMode(selectedOptions) !== 'default') {
      const rpc = activeTransport || await ensureTransport(fenceCheck);
      const response = await rpc.request('session/set_config_option', {
        sessionId, configId: 'permissionMode', value: 'default',
      });
      selectedOptions = response?.configOptions;
      if (permissionMode(selectedOptions) !== 'default') {
        return modelConfigFailure('MiniMax did not confirm permissionMode=default');
      }
    }
    const confirmed = parseModelConfig(selectedOptions);
    if (!confirmed.ok) return modelConfigFailure(confirmed.message);
    if (confirmed.currentModel !== model) {
      return modelConfigFailure('ACP model changed during permission negotiation');
    }
    return {
      ok: true,
      configOptions: clone(selectedOptions),
      model,
      models: [...confirmed.models],
      evidenceRef: confirmed.evidenceRef,
      configId: confirmed.option.id,
    };
  };

  const verifyProviderSession = async (input, {
    rpc,
    response,
    workspace,
  }) => {
    if (capability.verified !== true) {
      throw capabilityError(
        'authentication_unverified',
        'trusted ACP profile is not authenticated and verified',
      );
    }
    let created;
    try {
      created = await rpc.request('session/new', {
        cwd: workspace,
        additionalDirectories: [],
        mcpServers: [],
      });
    } catch (error) {
      throw capabilityError(
        'provider_unavailable',
        `ACP provider/session is unavailable: ${safeMessage(error)}`,
      );
    }
    if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
      throw capabilityError(
        'provider_unavailable',
        'ACP session/new did not return a sessionId',
      );
    }
    const selected = await selectModel(
      created.sessionId,
      created.configOptions,
      input.model || profile.defaultModel || null,
      rpc,
    );
    if (!selected.ok) {
      throw capabilityError(
        selected.code || 'model_config_unavailable',
        selected.message || 'ACP session model configuration is unavailable',
      );
    }
    if (
      Array.isArray(profile.models)
      && JSON.stringify(profile.models) !== JSON.stringify(selected.models)
    ) {
      throw capabilityError(
        'capability_mismatch',
        'ACP session model catalog does not match the trusted profile',
      );
    }
    if (
      profile.defaultModel
      && profile.defaultModel !== selected.model
    ) {
      throw capabilityError(
        'capability_mismatch',
        'ACP effective model does not match the trusted profile',
      );
    }
    let sessionClosed = false;
    if (response.agentCapabilities?.sessionCapabilities?.close) {
      await rpc.request('session/close', {
        sessionId: created.sessionId,
      }, {
        timeoutMs: Math.min(controlTimeoutMs, 5_000),
      });
      sessionClosed = true;
    }
    const measuredEvidenceRef =
      `acp-session-new:${collabConstraintsDigest({
        agentInfo: response.agentInfo,
        protocolVersion: response.protocolVersion,
        providerSessionId: created.sessionId,
        model: selected.model,
        models: selected.models,
        modelEvidenceRef: selected.evidenceRef,
      })}`;
    const measuredAuthentication = {
      status: 'provider_session_accepted',
      evidenceRef: measuredEvidenceRef,
    };
    const operations = [...(profile.operations || OBSERVABLE_ADAPTER_OPERATIONS)];
    if (!operations.includes('probeTurn')) operations.push('probeTurn');
    const measured = collabAdapterCapability(
      adapterId,
      {
        version: response.agentInfo.version,
        evidenceRef: measuredEvidenceRef,
        verified: true,
        transport: transportId,
        operations,
        models: [...selected.models],
        defaultModel: selected.model,
        supportsEffort: false,
        authentication: measuredAuthentication,
        catalogEvidenceRef: selected.evidenceRef,
        configurationEvidenceRef: selected.evidenceRef,
      },
      {
        transport: transportId,
        operations,
        supportsEffort: false,
      },
    );
    if (!measured.ok) {
      throw capabilityError(
        'capability_invalid',
        measured.receipt?.error?.message || 'measured ACP capability is invalid',
      );
    }
    capability = measured.capability;
    capabilityErrorValue = null;
    return {
      response,
      workspace,
      sessionId: created.sessionId,
      sessionClosed,
      model: selected.model,
      models: [...selected.models],
      modelEvidenceRef: selected.evidenceRef,
      measuredEvidenceRef,
      measuredAuthentication,
    };
  };

  async function handleRequest(message) {
    if (
      !message
      || typeof message !== 'object'
      || typeof message.method !== 'string'
      || !Object.hasOwn(message, 'id')
    ) {
      throw rpcError(-32600, 'invalid ACP reverse request');
    }
    if (REVERSE_DENIED_METHODS.has(message.method)) {
      throw rpcError(
        -32601,
        `${message.method} is unavailable without a trusted node guardrail`,
      );
    }
    if (message.method !== 'session/request_permission') {
      throw rpcError(-32601, `unsupported ACP reverse request: ${message.method}`);
    }

    const params = message.params;
    if (
      !params
      || typeof params !== 'object'
      || typeof params.sessionId !== 'string'
      || typeof params.toolCall?.toolCallId !== 'string'
      || !Array.isArray(params.options)
      || params.options.length === 0
    ) {
      throw rpcError(-32602, 'invalid session/request_permission payload');
    }
    const session = sessions.get(params.sessionId);
    const turn = session?.activeTurn;
    if (!session || !turn || !['running', 'permission_required'].includes(turn.status)) {
      throw rpcError(
        -32602,
        'permission request is not bound to an active managed prompt turn',
      );
    }
    const approvalPaths = [
      ...(Array.isArray(params.toolCall.locations)
        ? params.toolCall.locations.map((location) => location?.path)
        : []),
      params.toolCall.rawInput?.cwd,
    ].filter((candidate) => typeof candidate === 'string');
    const outsideWorkspace = approvalPaths.some((candidate) => {
      const resolved = path.isAbsolute(candidate)
        ? path.resolve(candidate)
        : path.resolve(session.cwd, candidate);
      return (
        resolved !== session.cwd
        && !resolved.startsWith(`${session.cwd}${path.sep}`)
      );
    });
    if (outsideWorkspace) {
      throw rpcError(
        -32602,
        'permission tool target is outside the managed workspace',
      );
    }

    const officialRequestId = String(message.id);
    const requestKey = `${message.method}:${officialRequestId}`;
    if (pendingPermissions.has(requestKey)) {
      throw rpcError(-32600, 'duplicate ACP permission request id');
    }
    const rawInput = params.toolCall.rawInput || {};
    const action = params.toolCall.kind === 'execute'
      ? {
          kind: 'subprocess',
          argv: [String(rawInput.command || '')],
          ...(rawInput.cwd ? { cwd: String(rawInput.cwd) } : {}),
          toolCallId: params.toolCall.toolCallId,
        }
      : { kind: 'control_plane' };
    const actionDigest = collabConstraintsDigest(action);
    const providerActionDigest = collabConstraintsDigest({
      method: message.method,
      params,
    });
    const request = {
      type: 'permission_request',
      adapterId,
      transport: transportId,
      sessionId: params.sessionId,
      turnId: turn.turnId,
      officialRequestId,
      runId: session.runId || null,
      participantId: session.participantId,
      action,
      actionDigest,
      providerActionDigest,
      options: clone(params.options),
      data: {
        ...clone(params),
        officialRequestId,
        runId: session.runId || null,
        participantId: session.participantId,
        toolCallId: params.toolCall.toolCallId,
        action,
        actionDigest,
        providerActionDigest,
        grantVersion: session.grantVersion,
      },
    };
    const runtime = turnRuntime.get(turn.turnId);
    if (!runtime?.rpc || typeof runtime.rpc.respond !== 'function') {
      throw rpcError(-32000, 'permission response channel is unavailable');
    }
    const pending = {
      requestKey,
      rpcId: message.id,
      request,
      session,
      turn,
      rpc: runtime.rpc,
      resolved: null,
      grantVersion: session.grantVersion,
    };
    pendingPermissions.set(requestKey, pending);
    turn.permissionRequests.push(request);
    recordEvent(session, turn, 'permission_request', {
      ...request,
      data: request.data,
    });
    runtime?.permissionSignal.signal();
    return { defer: true };
  }

  const recordEvent = (session, turn, type, data) => {
    session.eventSeq = (session.eventSeq || 0) + 1;
    const event = {
      seq: session.eventSeq,
      sessionId: session.officialSessionId,
      turnId: turn?.turnId || null,
      type,
      data: clone(data),
      rawType: 'session/update',
    };
    session.events.push(event);
    if (turn) turn.events.push(event);
    return event;
  };

  async function handleNotification(message) {
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') {
      return {
        ok: false,
        status: 'invalid_notification',
      };
    }
    if (message.method !== 'session/update') {
      return {
        ok: true,
        status: 'ignored',
      };
    }
    const params = message.params;
    const session = sessions.get(params?.sessionId);
    if (!session || !params?.update || typeof params.update !== 'object') {
      return {
        ok: true,
        status: 'ignored_unknown_session',
      };
    }
    if (session.replayMode === 'loading') {
      session.historyReplay.push({
        sessionId: params.sessionId,
        update: clone(params.update),
      });
      return {
        ok: true,
        status: 'history_replay',
      };
    }

    const update = params.update;
    const turn = session.activeTurn;
    if (update.sessionUpdate === 'config_option_update') {
      session.configOptions = clone(update.configOptions || []);
    }
    if (update.sessionUpdate === 'current_mode_update') {
      session.currentModeId = update.currentModeId;
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      const text = contentText(update.content);
      if (text && turn) {
        const runtime = turnRuntime.get(turn.turnId);
        runtime?.messageChunks.push({
          messageId: update.messageId || null,
          text,
        });
      }
      recordEvent(session, turn, 'message', {
        text,
        messageId: update.messageId || null,
      });
    } else if (
      update.sessionUpdate === 'tool_call'
      || update.sessionUpdate === 'tool_call_update'
    ) {
      recordEvent(session, turn, 'tool_call', update);
    } else {
      recordEvent(session, turn, 'event', update);
    }
    return {
      ok: true,
      status: 'event',
    };
  }

  const finalizeTurn = (runtime) => {
    if (runtime.finalized) return runtime.finalReceipt;
    runtime.finalized = true;
    const { session, turn, promptOutcome } = runtime;
    const clearActiveTurn = () => {
      if (session.activeTurn === turn) session.activeTurn = null;
    };
    session.turns ||= [];
    if (!session.turns.includes(turn)) session.turns.push(turn);
    if (!promptOutcome.ok) {
      const mapped = transportFailure(
        promptOutcome.error,
        'session/prompt',
        { prompt: true },
      );
      turn.status = mapped.status;
      turn.error = {
        code: mapped.code,
        message: mapped.message,
      };
      clearActiveTurn();
      runtime.finalReceipt = {
        ...mapped,
        result: null,
        session,
        turn,
      };
      runtime.permissionSignal.signal();
      return runtime.finalReceipt;
    }

    const stopReason = promptOutcome.response?.stopReason;
    turn.officialStopReason = stopReason || null;
    if (['cancelled', 'end_turn', 'refusal'].includes(stopReason)) {
      observations.finish(turn, stopReason);
    }
    if (stopReason === 'cancelled') {
      turn.status = 'cancelled';
      clearActiveTurn();
      runtime.finalReceipt = receiptFromOutcome(
        {
          ok: false,
          status: 'cancelled',
          code: 'cancelled',
          message: `${adapterId}: official ACP turn was cancelled`,
        },
        session,
        turn,
      );
      runtime.permissionSignal.signal();
      return runtime.finalReceipt;
    }
    if (stopReason !== 'end_turn') {
      turn.status = stopReason === 'refusal' ? 'refused' : 'error';
      clearActiveTurn();
      runtime.finalReceipt = receiptFromOutcome(
        {
          ok: false,
          status: turn.status,
          code: 'official_result_error',
          message: `${adapterId}: prompt stopped with ${stopReason || '(missing stopReason)'}`,
        },
        session,
        turn,
      );
      runtime.permissionSignal.signal();
      return runtime.finalReceipt;
    }

    const text = runtime.messageChunks.map((chunk) => chunk.text).join('');
    if (text.trim() === '') {
      turn.status = 'error';
      clearActiveTurn();
      runtime.finalReceipt = receiptFromOutcome(
        {
          ok: false,
          status: 'error',
          code: 'missing_result',
          message: `${adapterId}: end_turn did not contain a current-turn result`,
        },
        session,
        turn,
      );
      runtime.permissionSignal.signal();
      return runtime.finalReceipt;
    }
    turn.status = 'completed';
    turn.result = {
      text,
      messageIds: [
        ...new Set(
          runtime.messageChunks
            .map((chunk) => chunk.messageId)
            .filter(Boolean),
        ),
      ],
      stopReason,
      final: true,
    };
    clearActiveTurn();
    runtime.finalReceipt = receiptFromOutcome(
      {
        ok: true,
        status: 'completed',
        result: turn.result,
      },
      session,
      turn,
    );
    runtime.permissionSignal.signal();
    return runtime.finalReceipt;
  };

  const retireTimedOutPrompt = async (runtime, outcome) => {
    if (!runtime.promptTimeoutError) return null;
    const { session, turn, rpc } = runtime;
    const termination = await rpc.close().catch((closeError) => ({
      exited: false,
      error: safeMessage(closeError),
    }));
    runtime.timeoutIsolation = {
      cancelMethod: 'session/cancel',
      cancelConfirmed: outcome.ok && outcome.response?.stopReason === 'cancelled',
      cancellationError: outcome.ok ? null : transportFailure(outcome.error, 'session/cancel'),
      transportGeneration: session.transportGeneration ?? null,
      termination,
    };
    turn.timeoutIsolation = runtime.timeoutIsolation;
    return runtime.timeoutIsolation;
  };

  // Expose each request exactly once, even if ACP queues several before the first decision.
  const nextPermission = (turn) => turn.permissionRequests.find((item) => !item.respondedAt);

  const waitForTurnProgress = async (runtime) => {
    while (true) {
      if (nextPermission(runtime.turn)) {
        return {
          type: 'permission',
        };
      }
      if (runtime.finalized) {
        return {
          type: 'final',
          receipt: runtime.finalReceipt,
        };
      }
      const permissionPromise = runtime.permissionSignal.wait().then(() => ({
        type: 'permission',
      }));
      const finalPromise = runtime.finalizePromise.then((receipt) => ({
        type: 'final',
        receipt,
      }));
      const outcome = await Promise.race([
        permissionPromise,
        finalPromise,
      ]);
      if (outcome.type === 'final') return outcome;
    }
  };

  const adapter = {
    adapterId,
    fenceCustody: 'context',
    getCapability: () => clone(capability),
    getCapabilityError: () => clone(capabilityErrorValue),

    async probe(input = {}) {
      const probeFence = input.executionFence || null;
      const fenceCheck = await validateExecutionFence({
        executionFence: probeFence,
        writeScope: probeFence?.writeScope || [],
        userId: input.userId,
        grantVersion: input.grantVersion,
      }, probeFence?.workspaceRoot || input.workspaceRoot || verifiedWorkspaceRoot);
      if (!fenceCheck.ok) return fenceCheck;
      let probeTransport = null;
      let probeWorkspace = null;
      let outcome;
      try {
        probeWorkspace = await createPrivateProbeWorkspace(
          options.probeScratchRoot, peer.binary,
        );
        probeTransport = await createTransport({
          cwd: probeWorkspace,
          purpose: 'probe',
          fenceCheck,
        });
        const response = await initializeTransport(probeTransport);
        if (input.runVerification === true) {
          try {
            const verifiedSession = await verifyProviderSession(input, {
              rpc: probeTransport,
              response,
              workspace: probeWorkspace,
            });
            outcome = success('ready', {
              result: {
                protocolVersion: verifiedSession.response.protocolVersion,
                agentInfo: {
                  name: verifiedSession.response.agentInfo.name,
                  version: verifiedSession.response.agentInfo.version,
                },
                agentCapabilities: clone(
                  verifiedSession.response.agentCapabilities || {},
                ),
                workspace: verifiedSession.workspace,
                providerSessionAvailable: true,
                providerSessionClosed: verifiedSession.sessionClosed,
                model: verifiedSession.model,
                models: verifiedSession.models,
                modelEvidenceRef: verifiedSession.modelEvidenceRef,
                transport: transportId,
                configured: {
                  version: profile.version || null,
                  models: clone(profile.models || null),
                  defaultModel: profile.defaultModel || null,
                  authentication: clone(authentication),
                  evidenceRef: profile.evidenceRef || null,
                  operations: clone(profile.operations || null),
                },
                measured: {
                  version: verifiedSession.response.agentInfo.version,
                  models: [...verifiedSession.models],
                  defaultModel: verifiedSession.model,
                  authentication: clone(verifiedSession.measuredAuthentication),
                  evidenceRef: verifiedSession.measuredEvidenceRef,
                  languageEffort: null,
                },
              },
              capability: clone(capability),
              authentication: clone(verifiedSession.measuredAuthentication),
            });
          } catch (error) {
            if (error?.capabilityFailure === true) {
              revoked(error.adapterCode, safeMessage(error), { onlyWithoutSessions: true });
              outcome = failure(
                'capability_unavailable',
                error.adapterCode,
                `${adapterId}: ${safeMessage(error)}`,
              );
            } else {
              outcome = transportFailure(error, 'provider session verification');
            }
          }
        } else {
          outcome = success('initialized', {
            result: {
              protocolVersion: response.protocolVersion,
              agentInfo: {
                name: response.agentInfo.name,
                version: response.agentInfo.version,
              },
              agentCapabilities: clone(response.agentCapabilities || {}),
            },
            capability: clone(capability),
            authentication: {
              status: verified
                ? authenticationStatus(authentication)
                : 'unverified',
            },
          });
        }
      } catch (error) {
        if (error?.capabilityFailure === true) {
          revoked(error.adapterCode, safeMessage(error), { onlyWithoutSessions: true });
          outcome = failure(
            'capability_unavailable',
            error.adapterCode,
            `${adapterId}: ${safeMessage(error)}`,
          );
        } else {
          outcome = transportFailure(error, 'initialize');
        }
      }
      let cleanupError = null;
      if (probeTransport) {
        try {
          const transportEvidence = await probeTransport.close();
          if (
            transportEvidence
            && (
              transportEvidence.exited === false
              || transportEvidence.running === true
            )
          ) {
            cleanupError = new Error('ACP probe transport did not exit');
          } else if (outcome?.ok === true) {
            outcome.result = {
              ...(outcome.result || {}),
              probeTransportEvidence: transportEvidence,
            };
          }
        } catch (error) {
          cleanupError = error;
        }
      }
      if (probeWorkspace) {
        try {
          await removeProbeWorkspace(probeWorkspace);
        } catch (error) {
          cleanupError ||= error;
        }
      }
      if (cleanupError) {
        const message = `ACP probe cleanup failed: ${safeMessage(cleanupError)}`;
        return failure(
          'capability_unavailable',
          'probe_cleanup_failed',
          `${adapterId}: ${message}`,
        );
      }
      return outcome;
    },

    async openSession(context = {}) {
      const blocked = requireReady();
      if (blocked) return blocked;
      if (
        typeof context.participantId !== 'string'
        || typeof context.role !== 'string'
      ) {
        return failure(
          'invalid_request',
          'invalid_request',
          'openSession requires participantId and role',
        );
      }
      if (context.effort) {
        return failure(
          'capability_unavailable',
          'capability_unsupported',
          `${adapterId}: effort ${context.effort} is unsupported because no effective ACP effort mapping is evidenced`,
        );
      }
      const isolationError = await requireToolIsolation('openSession', {
        cwd: context.cwd || null,
      });
      if (isolationError) return isolationError;
      let cwd;
      try {
        cwd = await resolveCwd(context.cwd);
      } catch (error) {
        return failure(
          'invalid_request',
          'invalid_request',
          safeMessage(error),
        );
      }
      const fenceCheck = await validateExecutionFence(context, cwd);
      if (!fenceCheck.ok) return fenceCheck;
      let initializedResponse = null;
      let rpc = null;
      let createdSessionId = null;
      let released = false;
      const releaseProviderSession = async () => {
        if (released || !createdSessionId || !rpc) return;
        released = true;
        if (!initializedResponse?.agentCapabilities?.sessionCapabilities?.close) {
          return;
        }
        try {
          await rpc.request('session/close', { sessionId: createdSessionId }, {
            timeoutMs: Math.min(controlTimeoutMs, 5_000),
          });
        } catch {
          // Best-effort cleanup must not replace the operation failure.
        }
      };
      try {
        initializedResponse = await ensureInitialized(fenceCheck);
        rpc = await ensureTransport(fenceCheck);
        const created = await rpc.request('session/new', {
          cwd,
          additionalDirectories: [],
          mcpServers: [],
        });
        if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
          return modelConfigFailure('session/new did not return a sessionId');
        }
        createdSessionId = created.sessionId;
        const selected = await selectModel(
          created.sessionId,
          created.configOptions,
          context.model || profile.defaultModel || null,
          null,
          fenceCheck,
        );
        if (!selected.ok) {
          await releaseProviderSession();
          return {
            ...selected,
            result: null,
            session: null,
            turn: null,
          };
        }
        const session = {
          adapterId,
          relaySessionId: context.sessionId || context.relaySessionId || null,
          officialSessionId: created.sessionId,
          officialRef: created.sessionId,
          cwd,
          participantId: context.participantId,
          role: context.role,
          model: selected.model,
          models: [...selected.models],
          effort: null,
          modelEvidence: {
            source: 'acp_config_options',
            configId: selected.configId,
            evidenceRef: selected.evidenceRef,
          },
          configOptions: selected.configOptions,
          modes: clone(created.modes || null),
          currentModeId: created.modes?.currentModeId || null,
          executionFence: fenceCheck.fence,
          transportGeneration: activeTransportGeneration,
          writeScope: [...(context.writeScope || [])],
          userId: context.userId || context.executionFence?.userId || null,
          grantVersion: context.grantVersion || context.executionFence?.grantVersion || null,
          runId: context.runId || null,
          permissionApprovals: Array.isArray(context.permissionApprovals)
            ? clone(context.permissionApprovals)
            : [],
          permissionApprovalConsumer:
            typeof context.permissionApprovalConsumer === 'function'
              ? context.permissionApprovalConsumer
              : null,
          capabilityBinding: {
            adapterId,
            version: initializeResult.agentInfo.version,
            evidenceRef: capability.evidenceRef,
            transport: transportId,
            model: selected.model,
            effort: null,
            configurationEvidenceRef: selected.evidenceRef,
          },
          historyMode: 'current',
          historyEvents: [],
          historyReplay: [],
          replayMode: null,
          events: [],
          eventSeq: 0,
          activeTurn: null,
        turns: [],
          status: 'ready',
          closed: false,
        };
        sessions.set(session.officialSessionId, session);
        return success('ready', {
          result: {
            sessionId: session.officialSessionId,
            cwd,
            model: session.model,
            models: [...session.models],
            effort: null,
            modes: clone(session.modes),
          },
          session,
        });
      } catch (error) {
        await releaseProviderSession();
        const mapped = transportFailure(error, 'session/new');
        if (mapped.code === 'provider_unavailable') {
          revoked('provider_unavailable', mapped.message, {
            onlyWithoutSessions: true,
          });
        }
        return mapped;
      }
    },

    async resumeSession(session, expected = {}) {
      const blocked = requireReady();
      if (blocked) return blocked;
      const invalid = validateSession(session, { allowTransportRotation: true });
      if (invalid) return invalid;
      if (expected.effort) {
        return failure(
          'capability_unavailable',
          'capability_unsupported',
          `${adapterId}: effort ${expected.effort} is unsupported because no effective ACP effort mapping is evidenced`,
          { session },
        );
      }
      const hasControllerFence = Object.hasOwn(expected, 'executionFence');
      let launchFence = hasControllerFence
        ? expected.executionFence
        : session.executionFence || null;
      if (
        !hasControllerFence
        && session.executionFence
        && transportFenceBinding
      ) {
        const observation = await validateCollabExecutionFenceObservation(
          session.executionFence,
          {
            expected: transportFenceBinding.fence,
            workspaceRoot: session.cwd,
            writeScope: session.writeScope,
            userId: session.userId,
            grantVersion: session.grantVersion,
            expectedObservation: transportFenceBinding.expectedObservation,
          },
        );
        if (observation.ok) launchFence = transportFenceBinding.fence;
      }
      const fenceCheck = await validateExecutionFence({
        executionFence: launchFence,
        writeScope: expected.writeScope ?? session.writeScope ?? [],
        userId: expected.userId ?? session.userId,
        grantVersion: expected.grantVersion ?? session.grantVersion,
      }, expected.cwd ?? session.cwd);
      if (!fenceCheck.ok) {
        return {
          ...fenceCheck,
          session,
        };
      }
      const isolationError = await requireToolIsolation('resumeSession', {
        officialSessionId: session.officialSessionId,
        cwd: session.cwd,
      });
      if (isolationError) {
        return {
          ...isolationError,
          session,
        };
      }
      for (const key of ['participantId', 'role', 'model', 'userId', 'grantVersion']) {
        if (
          expected[key] !== undefined
          && expected[key] !== session[key]
        ) {
          return failure(
            'invalid_request',
            'configuration_mismatch',
            `${key} does not match the managed session`,
            { session },
          );
        }
      }
      if (
        expected.writeScope !== undefined
        && collabConstraintsDigest(expected.writeScope)
          !== collabConstraintsDigest(session.writeScope)
      ) {
        return failure(
          'invalid_request',
          'configuration_mismatch',
          'writeScope does not match the managed session',
          { session },
        );
      }
      if (!(await expectedCwdMatches(session, expected.cwd))) {
        return failure(
          'invalid_request',
          'configuration_mismatch',
          'cwd does not match the managed session',
          { session },
        );
      }
      let previousSession = null;
      let bindingInstalled = false;
      const restorePreviousBinding = () => {
        if (!bindingInstalled) return;
        if (previousSession) {
          sessions.set(session.officialSessionId, previousSession);
        } else {
          sessions.delete(session.officialSessionId);
        }
        bindingInstalled = false;
      };
      try {
        const initializedResponse = await ensureInitialized(fenceCheck);
        const rpc = await ensureTransport(fenceCheck);
        previousSession = sessions.get(session.officialSessionId) || null;
        // dsh rejects a second attachment to the same active session (-32602).
        if (peer === DSH && previousSession) {
          const mismatch = checkLiveSession(previousSession, session);
          if (mismatch) return { ...mismatch, session };
          return success('resumed', {
            result: { mode: 'native_resumed', historyReplayed: 0 },
            session: previousSession,
          });
        }
        session.executionFence = fenceCheck.fence;
        session.transportGeneration = activeTransportGeneration;
        sessions.set(session.officialSessionId, session);
        bindingInstalled = true;
        const sessionCapabilities =
          initializedResponse.agentCapabilities?.sessionCapabilities || {};
        const method = sessionCapabilities.resume
          ? 'session/resume'
          : 'session/load';
        session.replayMode = method === 'session/load' ? 'loading' : null;
        session.historyReplay = [];
        const response = await rpc.request(method, {
          sessionId: session.officialSessionId,
          cwd: session.cwd,
          additionalDirectories: [],
          mcpServers: [],
        });
        if (peer !== KIMI && !Array.isArray(response?.configOptions)) {
          restorePreviousBinding();
          return { ...modelConfigFailure('ACP resume did not confirm configOptions'), session };
        }
        if (Array.isArray(response?.configOptions)) {
          const selected = await selectModel(
            session.officialSessionId,
            response.configOptions,
            session.model,
            null,
            fenceCheck,
          );
          if (!selected.ok) {
            restorePreviousBinding();
            session.replayMode = null;
            session.historyReplay = [];
            return {
              ...selected,
              session,
            };
          }
          session.configOptions = selected.configOptions;
          session.models = [...selected.models];
          session.modelEvidence = {
            ...session.modelEvidence,
            configId: selected.configId,
            evidenceRef: selected.evidenceRef,
          };
        }
        if (method === 'session/load') {
          session.historyEvents = [...session.historyReplay];
          session.historyMode = 'native_loaded';
        } else {
          session.historyMode = 'native_resumed';
        }
        const historyReplayed = session.historyReplay.length;
        session.historyReplay = [];
        session.replayMode = null;
        session.activeTurn = null;
        session.status = 'ready';
        return success('resumed', {
          result: {
            mode: method === 'session/load' ? 'native_loaded' : 'native_resumed',
            historyReplayed,
          },
          session,
        });
      } catch (error) {
        restorePreviousBinding();
        session.replayMode = null;
        session.historyReplay = [];
        if (errorCode(error) === -32601 || (peer === MINIMAX && errorCode(error) === -32002)) {
          return failure(
            'capability_unavailable',
            'native_resume_unavailable',
            `${adapterId}: native ACP session restore is unavailable`,
            { session },
          );
        }
        return {
          ...transportFailure(error, 'session resume'),
          session,
        };
      }
    },

    startTurn: createTurnStartGuard(failure, async (session, input, turnStartLease) => {
      const blocked = requireReady();
      if (blocked) return blocked;
      const invalid = validateSession(session);
      if (invalid) return invalid;
      const inputError = validateInput(input);
      if (inputError) {
        return failure('invalid_request', 'invalid_request', inputError, { session });
      }
      const isolationError = await requireToolIsolation('startTurn', {
        officialSessionId: session.officialSessionId,
        cwd: session.cwd,
      });
      if (isolationError) {
        return {
          ...isolationError,
          session,
        };
      }
      if (session.activeTurn) {
        return failure(
          'invalid_request',
          'turn_in_progress',
          'session already has an active turn',
          { session },
        );
      }
      if (input.role !== undefined && input.role !== session.role) {
        return failure(
          'user_constraint_violation',
          'user_constraint_violation',
          'turn input cannot override the managed role',
          { session },
        );
      }
      if (input.effort || session.effort) {
        return failure(
          'capability_unavailable',
          'capability_unsupported',
          `${adapterId}: effort is unsupported because no effective ACP mapping is evidenced`,
          { session },
        );
      }
      const fenceCheck = await validateExecutionFence({
        executionFence: session.executionFence,
        writeScope: session.writeScope,
        userId: session.userId,
        grantVersion: session.grantVersion,
        executionFenceObservation:
          session.executionFence === transportFenceBinding?.fence
            ? transportFenceBinding.expectedObservation
            : null,
      }, session.cwd);
      if (!fenceCheck.ok) {
        return {
          ...fenceCheck,
          session,
        };
      }
      try {
        const stale = validateSession(session);
        if (stale) return stale;
        const rpc = await ensureTransport(fenceCheck);
        const invalidated = validateSession(session);
        if (invalidated) return invalidated;
        if (peer !== KIMI) {
          // A serialized session may predate a provider config_option_update.
          const live = sessions.get(session.officialSessionId);
          const mismatch = checkLiveSession(live, session);
          if (mismatch) return { ...mismatch, session };
          session.configOptions = clone(live.configOptions);
        }
        sessions.set(session.officialSessionId, session);
        const promptText = buildTurnPrompt(input, session);
        const turn = {
          adapterId,
          transport: transportId,
          turnId: input.turnId,
          nodeId: input.node?.nodeId ?? input.nodeId,
          sessionId: session.relaySessionId,
          officialSessionId: session.officialSessionId,
          status: 'running',
          events: [],
          result: null,
          permissionRequests: [],
          officialStopReason: null,
          cancellationRequested: false,
          capabilityBinding: clone(session.capabilityBinding),
        };
        const permissionSignal = createSignal();
        const runtime = {
          session,
          turn,
          rpc,
          permissionSignal,
          messageChunks: [],
          promptOutcome: null,
          finalizePromise: null,
          finalReceipt: null,
          finalized: false,
        };
        observations.bind(turn);
        turns.set(turn.turnId, turn);
        turnRuntime.set(turn.turnId, runtime);
        session.activeTurn = turn;
        const promptPromise = Promise.resolve().then(() => (
          rpc.request('session/prompt', {
            sessionId: session.officialSessionId,
            prompt: [{
              type: 'text',
              text: promptText,
            }],
          }, {
            timeoutMs: promptTimeoutMs,
            timeoutGraceMs: controlTimeoutMs,
            timeoutNotification: {
              method: 'session/cancel',
              params: { sessionId: session.officialSessionId },
            },
            onTimeout: () => {
              runtime.promptTimeoutError = rpcError(
                'rpc_timeout',
                `session/prompt timed out after ${promptTimeoutMs}ms`,
              );
              session.activeTurn = null;
              session.status = 'effect_unknown';
              turnStartLease.release();
              // Invalidate this generation at the logical deadline. The RPC
              // request stays pending briefly so the peer can confirm cancel.
              clearTransportGeneration();
            },
          })
        ));
        runtime.finalizePromise = promptPromise.then(
          async (response) => {
            if (runtime.promptTimeoutError) {
              runtime.promptOutcome = {
                ok: false,
                error: runtime.promptTimeoutError,
              };
              await retireTimedOutPrompt(runtime, { ok: true, response });
              return finalizeTurn(runtime);
            }
            runtime.promptOutcome = {
              ok: true,
              response,
            };
            return finalizeTurn(runtime);
          },
          async (error) => {
            const promptError = runtime.promptTimeoutError || error;
            runtime.promptOutcome = {
              ok: false,
              error: promptError,
            };
            if (runtime.promptTimeoutError) {
              await retireTimedOutPrompt(runtime, { ok: false, error });
            }
            return finalizeTurn(runtime);
          },
        );
        const progress = await waitForTurnProgress(runtime);
        if (progress.type === 'permission') {
          turn.status = 'permission_required';
          return success('permission_required', {
            result: null,
            session,
            turn,
            permissionRequests: [clone(nextPermission(turn))],
          });
        }
        return progress.receipt;
      } catch (error) {
        return transportFailure(error, 'session/prompt', { prompt: true });
      }
    }).startTurn,

    async readEvents(turn, cursor = 0, recovery = null) {
      if (!turn || turn.adapterId !== adapterId || !Array.isArray(turn.events)) {
        return failure(
          'invalid_request',
          'invalid_request',
          'turn belongs to another adapter',
        );
      }
      const events = recoveryEventWindow(turn.events, cursor, recovery);
      return success('events', {
        turn,
        result: {
          events: clone(events),
          nextCursor: recoveryNextCursor(events, cursor),
        },
      });
    },

    async respondPermission(request, decision = {}) {
      request = request?.adapterId
        ? request
        : (request?.data?.adapterId
            ? { ...request.data, seq: request.seq, rawType: request.rawType }
            : request);
      if (!request || request.type !== 'permission_request') {
        return failure(
          'invalid_request',
          'invalid_request',
          'official permission request is required',
        );
      }
      const requestKey = `session/request_permission:${request.data?.officialRequestId}`;
      const pending = pendingPermissions.get(requestKey);
      if (!pending) {
        return failure(
          'invalid_request',
          'unknown_official_request',
          'permission request did not originate from this ACP transport',
        );
      }
      if (
        request.adapterId !== adapterId
        || request.sessionId !== pending.request.sessionId
        || request.turnId !== pending.turn.turnId
        || request.actionDigest !== pending.request.actionDigest
        || request.data?.toolCallId !== pending.request.data.toolCallId
      ) {
        return failure(
          'invalid_request',
          'unknown_official_request',
          'permission request is not bound to the original session and tool call',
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
      if (
        typeof decision.actor?.id !== 'string'
        || decision.actor.id !== pending.session.userId
      ) {
        return failure(
          'unauthorized',
          'unauthorized',
          'permission user does not own the managed session',
        );
      }
      if (
        typeof decision.turnId !== 'string'
        || decision.turnId !== pending.turn.turnId
      ) {
        return failure(
          'stale_turn',
          'stale_turn',
          'permission decision belongs to another turn',
        );
      }
      if (
        typeof decision.approvalId !== 'string'
        || decision.approvalId === ''
        || typeof decision.actionDigest !== 'string'
        || decision.actionDigest !== pending.request.actionDigest
        || decision.grantVersion !== pending.grantVersion
        || !Number.isFinite(decision.expiresAt)
        || (
          decision.providerActionDigest !== undefined
          && decision.providerActionDigest !== pending.request.providerActionDigest
        )
      ) {
        return failure(
          'invalid_request',
          'approval_mismatch',
          'permission decision does not match the active request',
        );
      }
      if (Date.now() >= decision.expiresAt) {
        return failure(
          'stale_turn',
          'approval_expired',
          'permission approval expired before response',
        );
      }
      const runtime = turnRuntime.get(pending.turn.turnId);
      if (!runtime) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'permission response has no managed prompt continuation',
          {
            session: pending.session,
            turn: pending.turn,
            sideEffect: 'unknown',
          },
        );
      }
      if (runtime.finalized) {
        return failure(
          'error',
          'provider_terminal_before_authorization',
          'ACP agent finalized the prompt before the user authorization',
          {
            session: pending.session,
            turn: pending.turn,
          },
        );
      }
      if (!pending.rpc || typeof pending.rpc.respond !== 'function') {
        return failure(
          'effect_unknown',
          'permission_response_not_written',
          'ACP permission response channel is unavailable',
          {
            session: pending.session,
            turn: pending.turn,
            sideEffect: 'unknown',
          },
        );
      }
      const approvalKey = `${pending.session.officialSessionId}:${decision.approvalId}`;
      if (usedApprovals.has(approvalKey) || pending.resolved) {
        return failure(
          'invalid_request',
          'approval_consumed',
          'permission approval was already consumed',
        );
      }
      const desiredKind = decision.decision === 'allow'
        ? ['allow_once', 'allow_always']
        : ['reject_once', 'reject_always'];
      const option = desiredKind
        .map((kind) => pending.request.options.find((item) => item?.kind === kind))
        .find(Boolean);
      if (!option || typeof option.optionId !== 'string') {
        return failure(
          'capability_unavailable',
          'permission_option_unavailable',
          `official permission request has no ${decision.decision} option`,
          {
            session: pending.session,
            turn: pending.turn,
          },
        );
      }

      usedApprovals.add(approvalKey);
      pending.resolved = decision.decision;
      pending.turn.status = 'running';
      pending.request.respondedAt = new Date().toISOString();
      pending.request.decision = decision.decision;
      const approval = pending.session.permissionApprovals?.find(
        (item) => item.approvalId === decision.approvalId,
      );
      try {
        await pending.rpc.respond(pending.rpcId, {
          outcome: 'selected',
          optionId: option.optionId,
        });
      } catch (error) {
        pending.turn.status = 'effect_unknown';
        return failure(
          'effect_unknown',
          'permission_response_not_written',
          `ACP permission response was not written to the live ACP transport: ${safeMessage(error)}`,
          {
            session: pending.session,
            turn: pending.turn,
            sideEffect: 'unknown',
          },
        );
      }
      if (runtime.finalized) {
        pending.turn.status = 'effect_unknown';
        return failure(
          'effect_unknown',
          'permission_response_unknown',
          'ACP agent finalized the prompt before permission delivery was confirmed',
          { session: pending.session, turn: pending.turn, sideEffect: 'unknown' },
        );
      }
      const progress = await waitForTurnProgress(runtime);
      if (progress.type === 'final' && !progress.receipt.ok) {
        return { ...progress.receipt, status: 'effect_unknown', sideEffect: 'unknown' };
      }
      recordEvent(pending.session, pending.turn, 'authorization_ack', {
        officialRequestId: pending.request.officialRequestId,
        approvalId: decision.approvalId,
        runId: approval?.runId ?? pending.session.runId ?? decision.runId,
        nodeId: approval?.nodeId ?? pending.turn.nodeId,
        turnId: pending.turn.turnId,
        sessionId: pending.session.officialSessionId,
        participantId: approval?.participantId ?? pending.session.participantId,
        decision: decision.decision,
        actionDigest: pending.request.actionDigest,
        providerActionDigest: pending.request.providerActionDigest,
        grantVersion: decision.grantVersion,
        expiresAt: decision.expiresAt,
      });
      if (progress.type === 'permission') {
        pending.turn.status = 'permission_required';
        return success('permission_required', {
          session: pending.session,
          turn: pending.turn,
          events: clone(pending.turn.events),
          permissionRequests: [clone(nextPermission(pending.turn))],
        });
      }
      pending.turn.continuationRequestId = pending.request.officialRequestId;
      pending.turn.continuationTermination = {
        completed: true,
        stopReason: pending.turn.officialStopReason,
        terminalStatus: 'end_turn',
      };
      recordEvent(pending.session, pending.turn, 'termination', {
        completed: true,
        stopReason: pending.turn.officialStopReason,
        terminalStatus: 'end_turn',
      });
      return success(
        decision.decision === 'allow' ? 'resumed' : 'denied',
        {
          result: progress.receipt.result,
          session: pending.session,
          turn: pending.turn,
          events: clone(progress.receipt.events || []),
        },
      );
    },

    probeTurn: observations.probeTurn,

    async cancelTurn(turn) {
      if (!turn || turn.adapterId !== adapterId) {
        return failure(
          'invalid_request',
          'invalid_request',
          'turn belongs to another adapter',
        );
      }
      const runtime = turnRuntime.get(turn.turnId);
      if (!runtime) {
        if (turn.status === 'cancelled') {
          return success('cancelled', { turn });
        }
        if (turn.status === 'completed') {
          return success('already_terminated', { turn });
        }
        return failure(
          'effect_unknown',
          'effect_unknown',
          'turn has no live ACP prompt evidence for cancellation',
          {
            turn,
            sideEffect: 'unknown',
          },
        );
      }
      if (runtime.finalized) {
        return runtime.finalReceipt;
      }
      turn.cancellationRequested = true;
      for (const pending of pendingPermissions.values()) {
        if (
          pending.turn === turn
          && !pending.resolved
        ) {
          pending.resolved = 'cancelled';
          void pending.rpc?.respond(pending.rpcId, {
            outcome: 'cancelled',
          }).catch(() => {});
        }
      }
      runtime.permissionSignal.signal();
      try {
        await transport.notify('session/cancel', {
          sessionId: runtime.session.officialSessionId,
        });
      } catch (error) {
        return {
          ...transportFailure(error, 'session/cancel'),
          session: runtime.session,
          turn,
        };
      }
      let cancelTimer;
      const receipt = await Promise.race([
        runtime.finalizePromise,
        new Promise((resolve) => {
          cancelTimer = setTimeout(() => resolve(null), controlTimeoutMs);
        }),
      ]);
      clearTimeout(cancelTimer);
      if (!receipt) {
        const rpc = transport;
        clearTransportGeneration({ invalidateSessions: true });
        const evidence = await rpc.close({ force: true }).catch(() => null);
        return failure(
          'effect_unknown',
          'cancel_timeout',
          `ACP cancellation did not settle within ${controlTimeoutMs}ms`,
          { turn, termination: evidence, sideEffect: 'unknown' },
        );
      }
      if (!receipt.ok && receipt.status === 'cancelled') {
        return success('cancelled', {
          result: {
            stopReason: 'cancelled',
          },
          session: runtime.session,
          turn,
        });
      }
      return receipt;
    },

    async closeSession(session) {
      const invalid = validateSession(session);
      if (invalid) {
        if (session?.closed === true && session.adapterId === adapterId) {
          return success('closed', { session });
        }
        return invalid;
      }
      let turn = session.activeTurn;
      if (session.activeTurn) {
        const cancelled = await adapter.cancelTurn(session.activeTurn);
        turn = cancelled.turn || session.activeTurn;
      }
      const fenceCheck = await validateExecutionFence({
        executionFence: session.executionFence,
        writeScope: session.writeScope,
        userId: session.userId,
        grantVersion: session.grantVersion,
      }, session.cwd);
      if (!fenceCheck.ok) {
        return {
          ...fenceCheck,
          session,
          turn,
        };
      }
      try {
        const initializedResponse = await ensureInitialized(fenceCheck);
        const rpc = await ensureTransport(fenceCheck);
        if (initializedResponse.agentCapabilities?.sessionCapabilities?.close) {
          await rpc.request('session/close', {
            sessionId: session.officialSessionId,
          }, {
            timeoutMs: Math.min(controlTimeoutMs, 5_000),
          });
        }
        session.closed = true;
        session.status = 'closed';
        session.activeTurn = null;
        sessions.delete(session.officialSessionId);
        let transportEvidence = null;
        if (sessions.size === 0) {
          transportEvidence = await rpc.close();
          clearTransportGeneration();
        }
        return success('closed', {
          result: {
            sessionId: session.officialSessionId,
            transportClosed: sessions.size === 0,
            transportEvidence,
          },
          session,
          turn,
        });
      } catch (error) {
        return {
          ...transportFailure(error, 'session/close'),
          session,
          turn,
        };
      }
    },
  };

  const authority = Object.freeze({
    kind: peer.kind,
    adapterId: adapter.adapterId,
    operations: Object.freeze([...(capability?.operations || [])]),
  });
  adapter.createRestrictedFacade = (allowedOperations) => {
    const facade = createAdapterCapabilityFacade(
      adapter,
      capability,
      allowedOperations,
    );
    REGISTERED_ACP_ADAPTERS.set(facade, Object.freeze({
      kind: authority.kind,
      adapterId: authority.adapterId,
      operations: Object.freeze([...new Set(allowedOperations)]),
    }));
    return facade;
  };
  const frozen = Object.freeze(adapter);
  REGISTERED_ACP_ADAPTERS.set(frozen, authority);
  return frozen;
};

export const registeredAcpAdapterAuthority = (adapter) =>
  adapter && typeof adapter === 'object'
    ? REGISTERED_ACP_ADAPTERS.get(adapter) || null
    : null;

export const createKimiAcpAdapter = (options) => createAcpAdapter(KIMI, options);
export const createMiniMaxAcpAdapter = (options) => createAcpAdapter(MINIMAX, options);
export const createDshAcpAdapter = (options) => createAcpAdapter(DSH, options);
