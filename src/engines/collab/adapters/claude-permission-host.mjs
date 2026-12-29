#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isMainEntry } from '../../../main-entry.mjs';
import { createTurnObservations, guardTurnStart } from './turn-observations.mjs';
import { createAdapterCapabilityFacade } from '../adapter-facade.mjs';
import {
  OBSERVABLE_ADAPTER_OPERATIONS,
  collabConstraintsDigest,
  normalizeAdapterCapability,
} from '../contract.mjs';
import {
  createPermissionBroker,
  runPermissionMcpBroker,
} from './claude-permission-broker.mjs';
import {
  minimalAdapterEnvironment,
  resolveAdapterBinary,
} from './registry.mjs';
import {
  recoveryEventWindow,
  recoveryNextCursor,
} from './recovery-window.mjs';
import { validateCollabExecutionFenceHandle } from '../execution-fence.mjs';
import { buildTurnPrompt } from './turn-prompt.mjs';

export const CLAUDE_PERMISSION_HOST_DEFAULT_BINARY = 'claude';
export const CLAUDE_PERMISSION_HOST_DEFAULT_TOOL = 'mcp__relay_permission__decide';
export const CLAUDE_PERMISSION_HOST_SERVER_NAME = 'relay_permission';
export const CLAUDE_PERMISSION_HOST_TOOL_NAME = 'decide';
export const CLAUDE_PERMISSION_HOST_STDOUT_LIMIT_BYTES = 4 * 1024 * 1024;
export const CLAUDE_PERMISSION_HOST_STDERR_LIMIT_BYTES = 1024 * 1024;
export const CLAUDE_PERMISSION_HOST_DEFAULT_RESPONSE_DELIVERY_TIMEOUT_MS = 1000;
export const CLAUDE_PERMISSION_HOST_MAX_RESPONSE_DELIVERY_TIMEOUT_MS = 5000;

const MODULE_PATH = fileURLToPath(import.meta.url);
const SESSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLAUDE_VERSION_RE = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;
const MCP_COMPONENT_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const REGISTERED_CLAUDE_ADAPTERS = new WeakMap();

const safeMessage = (error) => error?.message || String(error);
const clone = (value) => structuredClone(value);
const EXECUTION_FENCE_RECORD_FIELDS = Object.freeze([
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
const executionFenceRecord = (value) => {
  const source = typeof value?.toRecord === 'function' ? value.toRecord() : value;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  return Object.fromEntries(
    EXECUTION_FENCE_RECORD_FIELDS
      .filter((field) => Object.hasOwn(source, field))
      .map((field) => [field, structuredClone(source[field])]),
  );
};
const defineRuntimeField = (target, key, value) => {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: false,
    writable: true,
    value,
  });
};

const receipt = ({
  ok,
  status,
  result = null,
  session = null,
  turn = null,
}) => ({ ok, status, result, session, turn });

const failure = (status, code, message, details = null, extra = {}) =>
  receipt({
    ok: false,
    status,
    session: extra.session || null,
    turn: extra.turn || null,
    result: { code, message, details },
  });

const success = (
  status,
  {
    result = null,
    session = null,
    turn = null,
    termination,
    permissionRequests = null,
  } = {},
) => ({
  ...receipt({ ok: true, status, result, session, turn }),
  ...(termination !== undefined ? { termination } : {}),
  ...(permissionRequests ? { permissionRequests } : {}),
});

const nonEmptyString = (value) =>
  typeof value === 'string' && value.trim() !== '';

const safeId = (value) =>
  nonEmptyString(value) && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value.trim());

const normalizeTools = (tools) => {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const normalized = [];
  for (const tool of tools) {
    if (typeof tool !== 'string' || tool.trim() === '') return null;
    const value = tool.trim();
    if (!/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(value)) return null;
    if (['*', 'all', 'default', 'Bash', 'Bash(*)', 'bypassPermissions'].includes(value)) {
      return null;
    }
    if (!normalized.includes(value)) normalized.push(value);
  }
  return normalized;
};

const validateProfile = (profile) => {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return { ok: false, message: 'trusted Claude profile is required' };
  }
  if (profile.verified !== true || profile.status !== 'ready') {
    return { ok: false, message: 'Claude profile must be measured and ready' };
  }
  if (!nonEmptyString(profile.version) || !nonEmptyString(profile.evidenceRef)) {
    return { ok: false, message: 'Claude profile requires version and evidenceRef' };
  }
  if (!Array.isArray(profile.models) || profile.models.length === 0) {
    return { ok: false, message: 'Claude profile requires the measured model enum' };
  }
  if (
    profile.models.some((model) => !nonEmptyString(model))
    || new Set(profile.models).size !== profile.models.length
  ) {
    return { ok: false, message: 'Claude profile models must be unique non-empty strings' };
  }
  if (
    profile.supportsEffort !== undefined
    && typeof profile.supportsEffort !== 'boolean'
  ) {
    return { ok: false, message: 'Claude profile supportsEffort must be boolean' };
  }
  if (
    profile.supportsEffort === true
    && (
      !Array.isArray(profile.efforts)
      || profile.efforts.length === 0
      || profile.efforts.some((effort) => !nonEmptyString(effort))
      || new Set(profile.efforts).size !== profile.efforts.length
    )
  ) {
    return {
      ok: false,
      message: 'Claude profile requires a unique non-empty measured efforts list',
    };
  }
  const tools = normalizeTools(profile.allowedTools);
  if (!tools) {
    return {
      ok: false,
      message: 'Claude profile requires an explicit non-empty safe allowedTools list',
    };
  }
  return {
    ok: true,
    profile: {
      ...clone(profile),
      allowedTools: tools,
    },
  };
};

const parseJsonLines = (stdout) => {
  const events = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch (error) {
      throw new Error(`invalid Claude stream-json line: ${safeMessage(error)}`);
    }
  }
  return events;
};

const appendNormalizedEvent = (turn, raw) => {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw
    : { type: 'event', data: raw };
  const data = source.data && typeof source.data === 'object'
    ? source.data
    : Object.fromEntries(
        Object.entries(source).filter(([key]) => ![
          'seq',
          'turnId',
          'type',
          'data',
          'rawType',
          'sourceLine',
          'at',
          'respondedAt',
        ].includes(key)),
      );
  const lastSeq = turn.events.reduce(
    (current, event) => (
      Number.isSafeInteger(event?.seq)
        ? Math.max(current, event.seq)
        : current
    ),
    0,
  );
  const event = {
    seq: lastSeq + 1,
    turnId: turn.turnId,
    type: source.type || 'event',
    data,
    ...(source.rawType ? { rawType: source.rawType } : {}),
    ...(Number.isSafeInteger(source.sourceLine)
      ? { sourceLine: source.sourceLine }
      : {}),
    ...(typeof source.at === 'string' ? { at: source.at } : {}),
    ...(typeof source.respondedAt === 'string'
      ? { respondedAt: source.respondedAt }
      : {}),
  };
  turn.events.push(event);
  return event;
};

const resultFromEvents = (events) => {
  const final = [...events].reverse().find((event) => event?.type === 'result');
  if (!final) {
    return {
      ok: false,
      status: 'error',
      result: {
        code: 'missing_result',
        message: 'Claude exited successfully without a current-turn result',
        details: null,
      },
      termination: null,
      stopReason: null,
    };
  }
  const finalData = final.data && typeof final.data === 'object'
    ? final.data
    : final;
  let summary = finalData.result ?? finalData.text ?? finalData;
  if (typeof summary === 'string') {
    try {
      summary = JSON.parse(summary);
    } catch {
      summary = { text: summary };
    }
  }
  return {
    ok: finalData.is_error !== true,
    status: finalData.is_error === true ? 'error' : 'completed',
    result: {
      summary,
      permissionDenials: Array.isArray(finalData.permission_denials)
        ? clone(finalData.permission_denials)
        : [],
      raw: clone(finalData),
    },
    termination: finalData,
    stopReason:
      finalData.stop_reason
      || finalData.stopReason
      || finalData.subtype
      || null,
  };
};

const createPermissionConfig = ({
  mcpServerName,
  socketPath,
  brokerToken,
  identity,
  timeoutMs,
}) => ({
  mcpServers: {
    [mcpServerName]: {
      type: 'stdio',
      command: process.execPath,
      args: [MODULE_PATH, '--mcp-broker'],
      env: {
        RELAY_CLAUDE_PERMISSION_SOCKET: socketPath,
        RELAY_CLAUDE_PERMISSION_TOKEN: brokerToken,
        RELAY_CLAUDE_PERMISSION_SERVER: mcpServerName,
        RELAY_CLAUDE_PERMISSION_TOOL: identity.toolName,
        RELAY_CLAUDE_PERMISSION_RUN: identity.runId,
        RELAY_CLAUDE_PERMISSION_NODE: identity.nodeId,
        RELAY_CLAUDE_PERMISSION_SESSION: identity.sessionId,
        RELAY_CLAUDE_PERMISSION_TURN: identity.turnId,
        RELAY_CLAUDE_PERMISSION_TIMEOUT_MS: String(timeoutMs),
      },
    },
  },
});

const buildArgs = ({
  session,
  input,
  profile,
  permissionTool,
  settings,
  mcpConfig,
}) => {
  const prompt = buildTurnPrompt(input, session);
  const args = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
  ];
  if (session.nativeEstablished === true) {
    args.push('--resume', session.officialRef);
  } else {
    args.push('--session-id', session.officialRef || session.officialSessionSeed);
  }
  args.push(
    '--permission-mode',
    'manual',
    '--permission-prompts',
    'host',
    '--permission-prompt-tool',
    permissionTool,
    '--mcp-config',
    JSON.stringify(mcpConfig),
    '--strict-mcp-config',
    '--settings',
    JSON.stringify(settings),
    '--setting-sources',
    'user',
    '--tools',
    profile.allowedTools.join(','),
  );
  if (session.model) args.push('--model', session.model);
  if (session.effort) args.push('--effort', session.effort);
  return { args, prompt };
};

const mcpToolResult = (value) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  isError: false,
});

const permissionDigest = ({ toolName, input }) =>
  collabConstraintsDigest({ tool_name: toolName, input });

const permissionAction = (toolName, input) => {
  const filePath = input.file_path || input.path || null;
  if (toolName === 'Read' && nonEmptyString(filePath)) {
    return { kind: 'file_read', path: filePath };
  }
  if (['Write', 'Edit'].includes(toolName) && nonEmptyString(filePath)) {
    const content = input.content ?? input.new_string;
    if (typeof content !== 'string') return null;
    return {
      kind: 'file_write',
      path: filePath,
      contentSha256: `sha256:${createHash('sha256').update(content).digest('hex')}`,
    };
  }
  if (toolName === 'Bash' && nonEmptyString(input.command)) {
    return {
      kind: 'subprocess',
      argv: [input.command],
      ...(nonEmptyString(input.cwd) ? { cwd: input.cwd } : {}),
    };
  }
  if (toolName === 'WebFetch' && nonEmptyString(input.url)) {
    return { kind: 'network', target: input.url };
  }
  return null;
};

const parseClaudeVersion = (value) =>
  String(value || '').match(CLAUDE_VERSION_RE)?.[1] || null;

export const defaultRunCommand = async ({
  binary,
  args,
  cwd,
  env,
  signal,
  onSpawn = null,
  onStdoutLine = null,
  terminationGraceMs = 1000,
  timeoutMs = 600_000,
  stdoutLimitBytes = CLAUDE_PERMISSION_HOST_STDOUT_LIMIT_BYTES,
  stderrLimitBytes = CLAUDE_PERMISSION_HOST_STDERR_LIMIT_BYTES,
}) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, args, {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: safeMessage(error),
        termination: {
          exited: false,
          exitCode: null,
          signal: null,
          signals: [],
          stopReason: null,
        },
      });
      return;
    }
    let stdout = '';
    let stdoutLineBuffer = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let closed = false;
    let terminationStarted = false;
    let abortReason = null;
    let spawnError = null;
    let killTimer = null;
    let timeoutTimer = null;
    let errorFallbackTimer = null;
    const signals = [];
    const stdoutCap = Number.isFinite(stdoutLimitBytes)
      ? Math.max(0, Math.floor(stdoutLimitBytes))
      : CLAUDE_PERMISSION_HOST_STDOUT_LIMIT_BYTES;
    const stderrCap = Number.isFinite(stderrLimitBytes)
      ? Math.max(0, Math.floor(stderrLimitBytes))
      : CLAUDE_PERMISSION_HOST_STDERR_LIMIT_BYTES;
    const emitStdoutLine = (line) => {
      if (typeof onStdoutLine !== 'function') return;
      const value = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (value.trim() === '') return;
      try {
        onStdoutLine(value);
      } catch {
        // The full bounded stdout remains available in the turn receipt.
      }
    };
    const consumeStdoutLines = (chunk) => {
      if (typeof onStdoutLine !== 'function') return;
      stdoutLineBuffer += chunk;
      let newline = stdoutLineBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutLineBuffer.slice(0, newline);
        stdoutLineBuffer = stdoutLineBuffer.slice(newline + 1);
        emitStdoutLine(line);
        newline = stdoutLineBuffer.indexOf('\n');
      }
    };
    const flushStdoutLine = () => {
      if (stdoutLineBuffer === '') return;
      const line = stdoutLineBuffer;
      stdoutLineBuffer = '';
      emitStdoutLine(line);
    };

    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (errorFallbackTimer) clearTimeout(errorFallbackTimer);
      signal?.removeEventListener?.('abort', onAbort);
    };

    const finish = (value) => {
      if (settled) return;
      flushStdoutLine();
      settled = true;
      cleanup();
      resolve({
        ...value,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        error: value.error || spawnError,
        aborted: abortReason === 'aborted',
        timedOut: abortReason === 'timeout',
        termination: {
          pid: child.pid,
          exited: closed && !spawnError,
          exitCode: value.exitCode ?? null,
          signal: value.signal ?? null,
          signals: [...signals],
          stopReason: abortReason || null,
          closedAt: closed && !spawnError ? new Date().toISOString() : null,
        },
      });
    };

    const signalGroup = (name) => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, name);
        } else {
          child.kill(name);
        }
        signals.push(name);
      } catch {
        try {
          child.kill(name);
          signals.push(name);
        } catch {
          // Missing close evidence keeps the cancellation result fail-closed.
        }
      }
    };

    const terminate = (reason = 'aborted') => {
      if (settled || closed || terminationStarted) return false;
      terminationStarted = true;
      abortReason = reason;
      signalGroup('SIGTERM');
      const grace = Number.isFinite(terminationGraceMs)
        ? Math.max(25, Math.min(terminationGraceMs, 10_000))
        : 1000;
      killTimer = setTimeout(() => {
        if (!closed && !settled) signalGroup('SIGKILL');
      }, grace);
      return true;
    };

    const onAbort = () => terminate('aborted');
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const append = (current, chunk, limit) => {
      const next = current + chunk.toString('utf8');
      if (Buffer.byteLength(next, 'utf8') <= limit) return next;
      return Buffer.from(next, 'utf8').subarray(0, limit).toString('utf8');
    };

    child.stdout.on('data', (chunk) => {
      if (stdoutTruncated) return;
      const text = chunk.toString('utf8');
      const next = stdout + text;
      if (Buffer.byteLength(next, 'utf8') > stdoutCap) {
        stdout = append(stdout, chunk, stdoutCap);
        stdoutTruncated = true;
      } else {
        stdout = next;
        consumeStdoutLines(text);
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderrTruncated) return;
      const next = stderr + chunk.toString('utf8');
      if (Buffer.byteLength(next, 'utf8') > stderrCap) {
        stderr = append(stderr, chunk, stderrCap);
        stderrTruncated = true;
      } else {
        stderr = next;
      }
    });
    child.on('error', (error) => {
      spawnError = safeMessage(error);
      if (!closed && !settled) {
        errorFallbackTimer = setTimeout(() => {
          finish({
            exitCode: null,
            signal: null,
            aborted: abortReason === 'aborted',
            error: spawnError,
          });
        }, 50);
      }
    });
    child.on('close', (exitCode, signalName) => {
      closed = true;
      finish({
        exitCode: spawnError ? null : exitCode,
        signal: spawnError ? null : signalName,
        aborted: abortReason === 'aborted',
      });
    });
    try {
      onSpawn?.({
        pid: child.pid,
        terminate,
        evidence: () => ({
          pid: child.pid,
          closed,
          signals: [...signals],
          stopReason: abortReason,
        }),
      });
    } catch {
      terminate('aborted');
    }
    if (signal?.aborted) terminate('aborted');
    else signal?.addEventListener('abort', onAbort, { once: true });
    const boundedTimeout = Number.isFinite(timeoutMs)
      ? Math.max(100, timeoutMs)
      : 600_000;
    timeoutTimer = setTimeout(() => terminate('timeout'), boundedTimeout);
  });

export const createClaudePermissionHostAdapter = (options = {}) => {
  const validated = validateProfile(options.profile);
  if (!validated.ok) throw new TypeError(validated.message);
  const profile = validated.profile;
  const binary = resolveAdapterBinary({
    binary: options.binary,
    envKey: 'RELAY_CLAUDE_BIN',
    command: CLAUDE_PERMISSION_HOST_DEFAULT_BINARY,
  });
  const runCommand = options.runCommand || options.runTransport || defaultRunCommand;
  const permissionBrokerFactory =
    options.permissionBrokerFactory || createPermissionBroker;
  const mcpServerName = String(options.mcpServerName || CLAUDE_PERMISSION_HOST_SERVER_NAME);
  const permissionToolName = String(
    options.permissionToolName || CLAUDE_PERMISSION_HOST_TOOL_NAME,
  );
  if (!MCP_COMPONENT_RE.test(mcpServerName) || mcpServerName.includes('__')) {
    throw new TypeError('mcpServerName must be a safe MCP component');
  }
  if (!MCP_COMPONENT_RE.test(permissionToolName) || permissionToolName.includes('__')) {
    throw new TypeError('permissionToolName must be a safe MCP component');
  }
  const permissionTool = `mcp__${mcpServerName}__${permissionToolName}`;
  const denyMessage = String(options.denyMessage || 'Denied by Relay user');
  const permissionTtlMs = Number.isFinite(options.permissionTtlMs)
    ? Math.max(1000, Math.min(options.permissionTtlMs, 3_600_000))
    : 300_000;
  const responseDeliveryTimeoutMs = Number.isFinite(options.responseDeliveryTimeoutMs)
    ? Math.max(
        25,
        Math.min(
          options.responseDeliveryTimeoutMs,
          CLAUDE_PERMISSION_HOST_MAX_RESPONSE_DELIVERY_TIMEOUT_MS,
        ),
      )
    : CLAUDE_PERMISSION_HOST_DEFAULT_RESPONSE_DELIVERY_TIMEOUT_MS;
  const terminationGraceMs = Number.isFinite(options.terminationGraceMs)
    ? Math.max(25, Math.min(options.terminationGraceMs, 10_000))
    : 1000;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(100, Math.min(options.timeoutMs, 24 * 60 * 60 * 1000))
    : 30 * 60 * 1000;
  const measuredCapability = (verified) => normalizeAdapterCapability({
    adapterId: 'claude-code-permission-host',
    version: profile.version,
    verified,
    evidenceRef: profile.evidenceRef,
    transport: 'permission-host-stream-json',
    operations: [...OBSERVABLE_ADAPTER_OPERATIONS],
    models: [...profile.models],
    supportsEffort: profile.supportsEffort === true,
    ...(profile.supportsEffort === true ? { efforts: [...profile.efforts] } : {}),
  });
  const initialCapability = measuredCapability(false);
  if (!initialCapability.ok) {
    throw new TypeError('Claude permission host capability is invalid');
  }
  let currentCapability = initialCapability.capability;

  const observations = createTurnObservations();
  const sessions = new Map();
  const pendingPermissions = new Map();
  const turnRuntime = new Map();
  const turnRuntimeKey = (runId, turnId) => `${runId}\0${turnId}`;
  const measurementFailure = () => (
    currentCapability.verified === true
      ? null
      : failure(
          'capability_unavailable',
          'probe_required',
          'Claude permission host requires a successful local measurement probe',
        )
  );

  const sessionRecord = (session) => {
    if (!session || typeof session !== 'object') return null;
    const identity = session.sessionIdentity;
    if (!nonEmptyString(identity)) return null;
    const record = sessions.get(identity);
    if (!record || record.session.adapterId !== adapter.adapterId) return null;
    return record;
  };

  const sessionBindingMatches = (session, record) => {
    const current = record.session;
    for (const key of [
      'runId',
      'participantId',
      'role',
      'cwd',
      'model',
      'effort',
      'userId',
      'grantVersion',
      'officialRef',
    ]) {
      if (session[key] !== current[key]) return false;
    }
    return (
      session.adapterId === current.adapterId
      && collabConstraintsDigest(session.writeScope)
        === collabConstraintsDigest(current.writeScope)
    );
  };

  const sessionRecordForTurn = (turn) => {
    if (!turn || typeof turn !== 'object' || !nonEmptyString(turn.turnId)) {
      return null;
    }
    return [...sessions.values()].find((record) => (
      record.session.activeTurn?.turnId === turn.turnId
      || record.session.turns?.some((item) => item.turnId === turn.turnId)
    )) || null;
  };

  const notifyTurn = (turn) => {
    const runtime = turnRuntime.get(turnRuntimeKey(turn.runId, turn.turnId));
    const waiters = runtime?.waiters?.splice(0) || [];
    for (const resolve of waiters) resolve();
  };

  const resolvePermission = (
    pending,
    {
      status,
      decision,
      message,
    },
  ) => {
    if (!pending || pending.consumedAt) return false;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    const decidedAt = new Date().toISOString();
    pending.consumedAt = decidedAt;
    pending.request.status = status;
    pending.request.decision = decision;
    pending.request.decidedAt = decidedAt;
    pending.turn.continuationRequestId = pending.request.permissionRequestId;
    pending.turn.continuationDecision = decision;
    pending.responseResolve(mcpToolResult(
      decision === 'allow'
        ? {
            behavior: 'allow',
            updatedInput: clone(pending.request.input),
          }
        : {
            behavior: 'deny',
            message,
          },
    ));
    return true;
  };

  const recordAuthorizationAck = (pending, authorization) => {
    const approval = pending.session.permissionApprovals?.find(
      (item) => item.approvalId === authorization.approvalId,
    );
    const ack = appendNormalizedEvent(pending.turn, {
      type: 'authorization_ack',
      data: {
        officialRequestId: pending.request.officialRequestId,
        approvalId: authorization.approvalId,
        runId: pending.request.runId,
        nodeId: approval?.nodeId ?? pending.turn.nodeId,
        turnId: pending.turn.turnId,
        sessionId: pending.request.sessionId,
        participantId: approval?.participantId ?? pending.session.participantId,
        decision: pending.request.decision,
        actionDigest: pending.request.actionDigest,
        providerActionDigest: pending.request.providerActionDigest,
        grantVersion: pending.request.grantVersion,
        expiresAt: pending.request.expiresAt,
      },
    });
    return ack;
  };

  const resolvePendingForTurn = (turn, status, message, deliveryError) => {
    for (const pending of pendingPermissions.values()) {
      if (pending.turn === turn) {
        pending.failResponseDelivery(deliveryError);
      }
      if (
        pending.turn === turn
        && pending.request.status === 'pending'
      ) {
        resolvePermission(pending, {
          status,
          decision: 'deny',
          message,
        });
      }
    }
  };

  const releasePendingForTurn = (turn) => {
    for (const [requestId, pending] of pendingPermissions) {
      if (pending.turn !== turn) continue;
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      pendingPermissions.delete(requestId);
    }
  };

  const archivedPermission = (requestId) => {
    if (!requestId) return null;
    for (const record of sessions.values()) {
      const session = record.session;
      const candidates = [
        ...(session.activeTurn ? [session.activeTurn] : []),
        ...(Array.isArray(session.turns) ? session.turns : []),
      ];
      for (const turn of candidates) {
        const request = Array.isArray(turn.permissionRequests)
          ? turn.permissionRequests.find((item) => (
              item?.permissionRequestId === requestId
              || item?.officialRequestId === requestId
            ))
          : null;
        if (request) return { request, session, turn };
      }
    }
    return null;
  };

  const providerTerminalObserved = (turn) =>
    turn?.finished === true
    || turn?.processDone?.exited === true
    || ['completed', 'error', 'cancelled'].includes(turn?.status)
    || turn?.events?.some((event) => event?.type === 'result') === true;

  const observeStdoutLine = (runtime, line) => {
    const value = String(line || '').trim();
    if (value === '' || !runtime) return;
    runtime.stdoutLinesObserved += 1;
    try {
      appendNormalizedEvent(runtime.turn, JSON.parse(value));
    } catch (error) {
      runtime.stdoutParseError = new Error(
        `invalid Claude stream-json line: ${safeMessage(error)}`,
      );
    }
  };

  const finishTurn = async (session, turn, response, error = null) => {
    const runtime = turnRuntime.get(turnRuntimeKey(turn.runId, turn.turnId));
    turn.processDone = response?.termination || {
      exited:
        response?.exitCode !== undefined
        || response?.signal !== undefined
        || response?.aborted === true,
      exitCode: response?.exitCode ?? null,
      signal: response?.signal ?? null,
      stopReason: null,
    };
    try {
      try {
        if (runtime?.stdoutParseError) throw runtime.stdoutParseError;
        const observedStdoutLines = runtime?.stdoutLinesObserved || 0;
        for (const event of parseJsonLines(response?.stdout).slice(observedStdoutLines)) {
          appendNormalizedEvent(turn, event);
        }
      } catch (parseError) {
        turn.status = 'error';
        turn.result = {
          code: 'invalid_official_event',
          message: safeMessage(parseError),
          details: null,
        };
        return;
      }

      const init = turn.events.find(
        (event) => (
          event?.type === 'system'
          && nonEmptyString(event.data?.session_id ?? event.session_id)
        ),
      );
      if (init) {
        const sessionId = init.data?.session_id ?? init.session_id;
        session.officialRef = sessionId;
        turn.officialSessionId = sessionId;
      }

      const outcome = resultFromEvents(turn.events);
      turn.processDone.stopReason ||= outcome.stopReason;
      if (
        turn.cancellationRequested === true
        || runtime?.controller?.signal.aborted
        || response?.aborted === true
      ) {
        turn.status = 'cancelled';
        turn.processDone.stopReason = 'cancelled';
        turn.result = {
          termination: turn.processDone,
          stopReason: turn.processDone.stopReason || 'cancelled',
          message: 'Claude turn was cancelled',
        };
        return;
      }

      turn.result = outcome.result;
      if (
        error
        || response?.exitCode !== 0
        || !outcome.ok
      ) {
        turn.status = 'error';
        if (error || response?.exitCode !== 0) {
          turn.result = {
            code: 'turn_failed',
            message: error ? safeMessage(error) : 'Claude exited without a successful turn result',
            details: {
              exitCode: response?.exitCode ?? null,
              signal: response?.signal ?? null,
              stderr: String(response?.stderr || '').slice(0, 2000),
            },
          };
        }
      } else {
        turn.status = 'completed';
        session.nativeEstablished = true;
      }
    } finally {
      // Close the registration guard before awaiting broker.close(): a
      // permission frame already queued on the MCP bridge must not register
      // after the pending map was released.
      turn.mcpClosed = true;
      resolvePendingForTurn(
        turn,
        'denied',
        turn.status === 'cancelled'
          ? 'Denied because the Relay turn was cancelled'
          : 'Denied because the Relay turn terminated',
        turn.status === 'cancelled' ? 'turn_cancelled' : 'turn_finished',
      );
      releasePendingForTurn(turn);
      await runtime?.broker?.close().catch(() => {});
      // Defensively clear anything that entered before the guard closed.
      releasePendingForTurn(turn);
      if (turn.continuationRequestId) {
        turn.continuationTermination = clone(turn.processDone);
      }
      if (turn.processDone?.exited === true) {
        observations.finish(turn, turn.status, { exited: true });
      }
      turn.finished = true;
      session.activeTurn = null;
      session.turns.push(turn);
      notifyTurn(turn);
      turnRuntime.delete(turnRuntimeKey(turn.runId, turn.turnId));
    }
  };

  const turnReceipt = (session, turn) => {
    if (turn.status === 'cancelled') {
      return success('cancelled', {
        result: turn.result,
        session,
        turn,
      });
    }
    if (turn.status === 'error') {
      return receipt({
        ok: false,
        status: 'error',
        result: turn.result,
        session,
        turn,
      });
    }
    return success('completed', {
      result: turn.result,
      session,
      turn,
    });
  };

  const waitForTurnState = async (session, turn) => {
    for (;;) {
      const pending = turn.permissionRequests.find(
        (request) => request.status === 'pending',
      );
      if (pending) {
        return success('permission_required', {
          session,
          turn,
          permissionRequests: turn.permissionRequests.filter(
            (request) => request.status === 'pending',
          ),
        });
      }
      if (turn.finished) return turnReceipt(session, turn);
      const runtime = turnRuntime.get(turnRuntimeKey(turn.runId, turn.turnId));
      if (!runtime) return turnReceipt(session, turn);
      await new Promise((resolve) => runtime.waiters.push(resolve));
    }
  };

  const permissionEventsForRequests = (turn, requests) => {
    const requestIds = new Set(
      requests
        .map((request) => request?.permissionRequestId)
        .filter(nonEmptyString),
    );
    return turn.events.filter((event) => (
      event?.type === 'permission_request'
      && (
        requests.includes(event.data)
        || (
          nonEmptyString(event.data?.permissionRequestId)
          && requestIds.has(event.data.permissionRequestId)
        )
      )
    ));
  };

  const registerPermission = (session, turn, raw, observeResponseWrite) => {
    if (turn.finished || turn.mcpClosed === true || session.activeTurn !== turn) {
      return Promise.resolve(mcpToolResult({
        behavior: 'deny',
        message: 'Relay permission broker has no active turn',
      }));
    }
    const toolName = raw?.tool_name;
    const input = raw?.input;
    if (
      !nonEmptyString(toolName)
      || !profile.allowedTools.includes(toolName)
      || !input
      || typeof input !== 'object'
      || Array.isArray(input)
    ) {
      return Promise.resolve(mcpToolResult({
        behavior: 'deny',
        message: 'Relay permission broker rejected an unverified tool request',
      }));
    }
    const capturedInput = clone(input);
    const action = permissionAction(toolName, capturedInput);
    if (!action) {
      return Promise.resolve(mcpToolResult({
        behavior: 'deny',
        message: 'Relay permission broker cannot normalize this tool action',
      }));
    }
    const permissionRequestId = randomUUID();
    const issuedAt = Date.now();
    const officialRequestId = nonEmptyString(raw?.tool_use_id)
      ? raw.tool_use_id
      : permissionRequestId;
    const request = {
      type: 'permission_request',
      permissionRequestId,
      officialRequestId,
      runId: session.runId,
      participantId: session.participantId,
      role: session.role,
      sessionId: session.officialRef,
      turnId: turn.turnId,
      grantVersion: session.grantVersion,
      userId: session.userId,
      toolName,
      input: capturedInput,
      action,
      actionDigest: collabConstraintsDigest(action),
      providerActionDigest: permissionDigest({ toolName, input: capturedInput }),
      issuedAt,
      expiresAt: issuedAt + permissionTtlMs,
      status: 'pending',
    };
    const deferred = {};
    const response = new Promise((resolve) => {
      deferred.resolve = resolve;
    });
    let resolveResponseDelivery;
    const responseDelivered = new Promise((resolve) => {
      resolveResponseDelivery = resolve;
    });
    const expectedToolUseId = nonEmptyString(raw?.tool_use_id)
      ? raw.tool_use_id
      : null;
    let responseDeliverySettled = false;
    let responseDeliveryTimer = null;
    const reportResponseDelivery = (evidence) => {
      if (responseDeliverySettled) return false;
      responseDeliverySettled = true;
      if (responseDeliveryTimer) {
        clearTimeout(responseDeliveryTimer);
        responseDeliveryTimer = null;
      }
      const associationMatches =
        expectedToolUseId === null
        || (
          evidence?.toolUseId === expectedToolUseId
          && evidence?.officialRequestId === expectedToolUseId
        );
      resolveResponseDelivery({
        ok: evidence?.written === true && associationMatches,
        written: evidence?.written === true,
        associationMatches,
        toolUseId: evidence?.toolUseId || null,
        officialRequestId: evidence?.officialRequestId || null,
        error: evidence?.error || null,
      });
      return true;
    };
    const failResponseDelivery = (error) => reportResponseDelivery({
      written: false,
      toolUseId: expectedToolUseId,
      officialRequestId: expectedToolUseId,
      error,
    });
    const armResponseDelivery = () => {
      if (responseDeliverySettled || responseDeliveryTimer) return;
      responseDeliveryTimer = setTimeout(() => {
        failResponseDelivery('response_delivery_timeout');
      }, responseDeliveryTimeoutMs);
      responseDeliveryTimer.unref?.();
    };
    if (typeof observeResponseWrite === 'function') {
      observeResponseWrite(reportResponseDelivery);
    } else {
      reportResponseDelivery({
        written: false,
        toolUseId: expectedToolUseId,
        officialRequestId: expectedToolUseId,
        error: 'response write observer is unavailable',
      });
    }
    const pending = {
      request,
      responseResolve: deferred.resolve,
      responseDelivered,
      armResponseDelivery,
      failResponseDelivery,
      session,
      turn,
      consumedAt: null,
      timer: null,
    };
    pending.timer = setTimeout(() => {
      if (resolvePermission(pending, {
        status: 'expired',
        decision: 'deny',
        message: 'Denied because the Relay permission approval expired',
      })) {
        notifyTurn(turn);
      }
    }, permissionTtlMs);
    pending.timer.unref?.();
    pendingPermissions.set(permissionRequestId, pending);
    turn.permissionRequests.push(request);
    appendNormalizedEvent(turn, {
      type: 'permission_request',
      data: request,
    });
    notifyTurn(turn);
    return response;
  };

  const publicPermissionFingerprint = (request) =>
    collabConstraintsDigest({
      permissionRequestId: request?.permissionRequestId,
      officialRequestId: request?.officialRequestId,
      runId: request?.runId,
      participantId: request?.participantId,
      role: request?.role,
      sessionId: request?.sessionId,
      turnId: request?.turnId,
      grantVersion: request?.grantVersion,
      userId: request?.userId,
      toolName: request?.toolName,
      input: request?.input,
      action: request?.action,
      actionDigest: request?.actionDigest,
      issuedAt: request?.issuedAt,
      expiresAt: request?.expiresAt,
    });

  const adapter = {
    adapterId: 'claude-code-permission-host',
    fenceCustody: 'context',
    binary,

    getCapability() {
      return clone(currentCapability);
    },

    getPendingPermissionCount() {
      return pendingPermissions.size;
    },

    async probe({ workspaceRoot } = {}) {
      const cwd = await realpath(
        workspaceRoot || options.workspaceRoot || options.cwd || profile.workspaceRoot || process.cwd(),
      ).catch(() => null);
      if (!cwd) {
        return failure(
          'capability_unavailable',
          'workspace_unavailable',
          'Claude probe requires an existing working directory',
        );
      }
      const env = minimalAdapterEnvironment(options.env);
      if (typeof options.probeCommand !== 'function') {
        currentCapability = measuredCapability(false).capability;
        return failure('capability_unavailable', 'execution_guard_required', 'a trusted Claude probe launcher is required');
      }
      const versionRun = await options.probeCommand({
        binary,
        args: ['--version'],
        cwd,
        env,
        timeoutMs: 5000,
      });
      const actualVersion = parseClaudeVersion(
        `${versionRun.stdout}\n${versionRun.stderr}`,
      );
      const versionEvidence = {
        source: 'claude --version',
        expectedVersion: profile.version,
        observedVersion: actualVersion,
        matched: actualVersion === profile.version,
      };
      const providerConfiguration =
        profile.provider ?? profile.authentication ?? null;
      const provider = {
        configured: providerConfiguration !== null,
        configurationEvidenceRef:
          nonEmptyString(providerConfiguration?.evidenceRef)
            ? providerConfiguration.evidenceRef
            : null,
        status: 'not_tested',
        started: false,
        authenticated: null,
        evidenceRef: null,
      };
      if (
        versionRun.exitCode !== 0
        || actualVersion === null
        || actualVersion !== profile.version
      ) {
        currentCapability = measuredCapability(false).capability;
        return failure(
          'capability_unavailable',
          'version_mismatch',
          `Claude version mismatch: expected ${profile.version}, observed ${actualVersion || 'unavailable'}`,
          {
            exitCode: versionRun.exitCode,
            signal: versionRun.signal,
            stderr: String(versionRun.stderr || '').slice(0, 2000),
            versionEvidence,
            provider,
          },
        );
      }
      const verifiedCapability = measuredCapability(true);
      currentCapability = verifiedCapability.capability;
      const capability = clone(currentCapability);
      const ready = success('ready', {
        result: {
          capability,
          version: actualVersion,
          versionEvidence,
          versionOutput: versionRun.stdout.trim(),
          versionTermination: clone(versionRun.termination || null),
          provider,
          permissionBridge: {
            implemented: typeof createPermissionBroker === 'function',
            protocol: 'mcp-stdio+unix-socket',
            serverName: mcpServerName,
            toolName: permissionTool,
          },
        },
      });
      return { ...ready, capability };
    },

    async openSession(context = {}) {
      const unmeasured = measurementFailure();
      if (unmeasured) return unmeasured;
      if (!safeId(context.runId)) {
        return failure('invalid_request', 'invalid_request', 'openSession requires runId');
      }
      const participant = context.participant || {};
      const participantId = context.participantId || participant.participantId;
      const role = context.role || participant.role;
      if (!safeId(participantId) || !safeId(role)) {
        return failure(
          'invalid_request',
          'invalid_request',
          'openSession requires participantId and role',
        );
      }
      const fence = context.executionFence || options.executionFence;
      const requestedCwd =
        context.cwd
        || context.workspaceRoot
        || fence?.workspaceRoot;
      if (!requestedCwd) {
        return failure('invalid_request', 'invalid_request', 'openSession requires cwd');
      }
      if (
        !fence
        || fence.verified !== true
        || typeof fence.wrapInvocation !== 'function'
        || !Array.isArray(fence.writeScope)
      ) {
        return failure(
          'capability_unavailable',
          'execution_guard_required',
          'a verified external execution guard is required',
        );
      }
      const writeScope = context.writeScope ?? participant.writeScope;
      const userId = context.userId ?? participant.userId ?? fence.userId ?? null;
      const grantVersion =
        context.grantVersion
        ?? participant.grantVersion
        ?? fence.grantVersion
        ?? null;
      const model = context.model ?? participant.model ?? null;
      const effort = context.effort ?? participant.effort ?? null;
      if (!safeId(userId)) {
        return failure(
          'unauthorized',
          'user_identity_required',
          'a verified execution guard must bind the managed user',
        );
      }
      if (!Number.isInteger(grantVersion) || grantVersion < 0) {
        return failure(
          'capability_unavailable',
          'grant_version_invalid',
          'a verified execution guard must bind an integer grantVersion',
        );
      }
      if (
        !Array.isArray(writeScope)
        || collabConstraintsDigest(writeScope)
          !== collabConstraintsDigest(fence.writeScope)
      ) {
        return failure(
          'invalid_request',
          'write_scope_changed',
          'session writeScope does not match the external execution guard',
        );
      }
      if (
        userId !== null
        && fence.userId !== undefined
        && userId !== fence.userId
      ) {
        return failure(
          'user_constraint_violation',
          'user_constraint_violation',
          'session user does not match the external execution guard',
        );
      }
      if (
        grantVersion !== null
        && fence.grantVersion !== undefined
        && grantVersion !== fence.grantVersion
      ) {
        return failure(
          'paused',
          'grant_version_changed',
          'session grantVersion does not match the external execution guard',
        );
      }
      const cwd = await realpath(requestedCwd).catch(() => null);
      const fenceRoot = await realpath(fence.workspaceRoot).catch(() => null);
      if (!cwd || cwd !== fenceRoot) {
        return failure(
          'invalid_request',
          'workspace_mismatch',
          'execution guard root must match the managed cwd',
        );
      }
      const requestedSessionId =
        context.sessionId
        || context.relaySessionId
        || randomUUID();
      if (!SESSION_UUID_RE.test(requestedSessionId)) {
        return failure(
          'invalid_request',
          'invalid_session_id',
          'native Claude session id must be a UUID',
        );
      }
      if (
        model
        && !profile.models.includes(model)
      ) {
        return failure(
          'capability_unavailable',
          'model_not_verified',
          `model is not in the measured profile: ${model}`,
        );
      }
      if (
        effort
        && (
          profile.supportsEffort !== true
          || !Array.isArray(profile.efforts)
          || !profile.efforts.includes(effort)
        )
      ) {
        return failure(
          'capability_unavailable',
          'effort_not_verified',
          `effort is not in the measured profile: ${effort}`,
        );
      }
      const session = {
        adapterId: adapter.adapterId,
        sessionIdentity: randomUUID(),
        runId: context.runId,
        participantId,
        role,
        cwd,
        model,
        effort,
        writeScope: [...writeScope],
        userId,
        grantVersion,
        executionFence: executionFenceRecord(fence),
        officialSessionSeed: requestedSessionId,
        officialRef: requestedSessionId,
        relaySessionId: requestedSessionId,
        nativeEstablished: false,
        activeTurn: null,
        turns: [],
        closed: false,
      };
      defineRuntimeField(session, 'runtimeExecutionFence', fence);
      sessions.set(session.sessionIdentity, {
        session,
        executionFence: fence,
      });
      return success('ready', { session });
    },

    async resumeSession(incomingSession, expected = {}) {
      const unmeasured = measurementFailure();
      if (unmeasured) return unmeasured;
      const record = sessionRecord(incomingSession);
      if (
        !record
        || record.session.closed === true
        || !sessionBindingMatches(incomingSession, record)
      ) {
        if (!record && incomingSession?.officialRef) {
          return failure(
            'capability_unavailable',
            'native_resume_unavailable',
            'native Claude session is unavailable in this daemon process; rebuild from the persisted context',
          );
        }
        return failure('invalid_request', 'invalid_session', 'managed session is unavailable');
      }
      const session = record.session;
      for (const key of [
        'runId',
        'participantId',
        'role',
        'model',
        'effort',
        'userId',
        'grantVersion',
        'officialRef',
      ]) {
        if (expected[key] !== undefined && expected[key] !== session[key]) {
          return failure(
            'invalid_request',
            'configuration_mismatch',
            `${key} does not match the managed session`,
          );
        }
      }
      if (
        expected.cwd
        && await realpath(expected.cwd).catch(() => null) !== session.cwd
      ) {
        return failure(
          'invalid_request',
          'configuration_mismatch',
          'cwd does not match the managed session',
        );
      }
      if (
        expected.writeScope
        && collabConstraintsDigest(expected.writeScope)
          !== collabConstraintsDigest(session.writeScope)
      ) {
        return failure(
          'invalid_request',
          'configuration_mismatch',
          'writeScope does not match the managed session',
        );
      }
      return success('resumed', {
        result: { mode: 'native', officialRef: session.officialRef },
        session,
      });
    },

    startTurn: guardTurnStart(failure, async (incomingSession, input = {}) => {
      const unmeasured = measurementFailure();
      if (unmeasured) return unmeasured;
      const record = sessionRecord(incomingSession);
      if (
        !record
        || record.session.closed === true
        || !sessionBindingMatches(incomingSession, record)
      ) {
        return failure('invalid_request', 'invalid_session', 'managed session is unavailable');
      }
      const session = record.session;
      const fence = record.executionFence;
      if (!options.runCommand && !options.runTransport) {
        const checked = await validateCollabExecutionFenceHandle(fence, {
          workspaceRoot: session.cwd,
          writeScope: session.writeScope,
          userId: session.userId,
          grantVersion: session.grantVersion,
        });
        if (!checked.ok) return failure('capability_unavailable', 'execution_guard_required', checked.message);
      }
      if (session.activeTurn) {
        return failure('invalid_request', 'turn_in_progress', 'session already has an active turn');
      }
      if (!safeId(input.runId) || input.runId !== session.runId) {
        return failure('invalid_request', 'run_mismatch', 'turn runId does not match the session');
      }
      const turnId = input.turnId || input.turn?.turnId;
      if (!safeId(turnId)) {
        return failure('invalid_request', 'invalid_request', 'turn requires turnId');
      }
      const nodeId = input.node?.nodeId || input.nodeId;
      if (!safeId(nodeId)) {
        return failure('invalid_request', 'invalid_request', 'turn requires nodeId');
      }
      if (
        input.node?.participantId !== undefined
        && input.node.participantId !== session.participantId
      ) {
        return failure(
          'invalid_request',
          'participant_mismatch',
          'turn participantId does not match the managed session',
        );
      }
      if (
        input.node?.role !== undefined
        && input.node.role !== session.role
      ) {
        return failure(
          'user_constraint_violation',
          'role_mismatch',
          'turn role does not match the managed session',
        );
      }
      if (
        input.node?.grantVersion !== undefined
        && input.node.grantVersion !== session.grantVersion
      ) {
        return failure(
          'paused',
          'grant_version_changed',
          'turn grantVersion changed after the session was opened',
        );
      }
      if (
        input.node?.writeScope !== undefined
        && collabConstraintsDigest(input.node.writeScope)
          !== collabConstraintsDigest(session.writeScope)
      ) {
        return failure(
          'invalid_request',
          'write_scope_changed',
          'turn writeScope changed after the session was opened',
        );
      }
      const settings = {
        disableAllHooks: true,
        permissions: { ask: [...profile.allowedTools] },
      };
      const brokerToken = randomBytes(32).toString('hex');
      let turn = null;
      const permissionIdentity = {
        serverName: mcpServerName,
        toolName: permissionToolName,
        runId: session.runId,
        nodeId,
        sessionId: session.relaySessionId,
        turnId,
        allowedTools: [...profile.allowedTools],
      };
      const broker = await permissionBrokerFactory({
        identity: permissionIdentity,
        token: brokerToken,
        connectionTimeoutMs: permissionTtlMs + 5000,
        onPermission: (request, onResponseWrite) => registerPermission(
          session,
          turn,
          request,
          onResponseWrite,
        ),
      }).catch((error) => {
        throw new Error(`failed to start Claude permission broker: ${safeMessage(error)}`);
      });
      if (session.closed) {
        await broker.close();
        return failure('invalid_request', 'invalid_session', 'managed session is closed');
      }
      let built;
      let env;
      let invocation;
      try {
        const mcpConfig = createPermissionConfig({
          mcpServerName,
          socketPath: broker.socketPath,
          brokerToken,
          identity: permissionIdentity,
          timeoutMs: permissionTtlMs + 5000,
        });
        built = buildArgs({
          session,
          input: { ...input, turnId },
          profile,
          permissionTool,
          settings,
          mcpConfig,
        });
        env = minimalAdapterEnvironment(options.env);
        invocation = {
          binary,
          args: built.args,
          argv: [binary, ...built.args],
          cwd: session.cwd,
          env,
        };
        invocation = {
          ...invocation,
          ...fence.wrapInvocation(invocation),
        };
        invocation.argv ||= [invocation.binary, ...invocation.args];
      } catch (error) {
        await broker.close().catch(() => {});
        throw error;
      }
      const controller = new AbortController();
      const auditArgv = invocation.argv.map((argument) => {
        if (argument === built.prompt) return '<relay-collab-prompt>';
        return String(argument).replaceAll(brokerToken, '[REDACTED]');
      });
      turn = {
        adapterId: adapter.adapterId,
        runId: session.runId,
        sessionId: session.officialRef,
        turnId,
        nodeId,
        status: 'running',
        events: [],
        result: null,
        permissionRequests: [],
        permissionDenials: [],
        processDone: null,
        finished: false,
        audit: {
          argv: auditArgv,
          cwd: session.cwd,
          env,
          permissionTool,
          allowedTools: [...profile.allowedTools],
        },
      };
      observations.bind(turn);
      session.activeTurn = turn;
      const runtime = {
        broker,
        session,
        turn,
        controller,
        waiters: [],
        processControl: null,
        runPromise: null,
        stdoutLinesObserved: 0,
        stdoutParseError: null,
      };
      turnRuntime.set(turnRuntimeKey(turn.runId, turn.turnId), runtime);
      const runPromise = Promise.resolve()
        .then(() => runCommand({
          ...invocation,
          input: null,
          signal: controller.signal,
          onStdoutLine: (line) => observeStdoutLine(runtime, line),
          audit: turn.audit,
          terminationGraceMs,
          timeoutMs,
          onSpawn: (control) => {
            runtime.processControl = control;
          },
        }))
        .then(
          (response) => finishTurn(session, turn, response),
          (error) => finishTurn(
            session,
            turn,
            {
              exitCode: null,
              signal: null,
              stdout: '',
              stderr: safeMessage(error),
            },
            error,
          ),
        );
      runtime.runPromise = runPromise;
      return waitForTurnState(session, turn);
    }, (session) => sessionRecord(session)?.session),

    async readEvents(turn, cursor = 0, recovery = null) {
      if (!turn || !Array.isArray(turn.events)) {
        return failure('invalid_request', 'invalid_turn', 'turn event log is unavailable');
      }
      const events = clone(
        recoveryEventWindow(turn.events, cursor, recovery),
      );
      return success('events', {
        result: {
          events,
          nextCursor: recoveryNextCursor(events, cursor),
        },
        turn,
      });
    },

    async respondPermission(request, decision = {}) {
      request = request?.data || request;
      const requestId =
        request?.permissionRequestId
        || request?.officialRequestId
        || null;
      const pending = requestId ? pendingPermissions.get(requestId) : null;
      if (!pending) {
        const archived = archivedPermission(requestId);
        if (!archived) {
          return failure(
            'paused',
            'unknown_permission_request',
            'permission request did not originate from an active managed broker',
          );
        }
        if (
          publicPermissionFingerprint(request)
            !== publicPermissionFingerprint(archived.request)
        ) {
          return failure(
            'paused',
            'permission_binding_mismatch',
            'permission request binding changed after issuance',
            null,
            { session: archived.session, turn: archived.turn },
          );
        }
        if (
          decision.trustedChannel !== true
          || decision.actor?.kind !== 'user'
          || decision.actor?.authenticated !== true
          || decision.actor?.id !== archived.session.userId
        ) {
          return failure(
            'unauthorized',
            'unauthorized',
            'only the trusted Relay user channel may answer the Claude broker',
            null,
            { session: archived.session, turn: archived.turn },
          );
        }
        if (archived.request.status === 'expired') {
          return failure(
            'paused',
            'approval_expired',
            'permission request expired before the user decision',
            null,
            { session: archived.session, turn: archived.turn },
          );
        }
        if (archived.request.status !== 'pending') {
          return failure(
            'paused',
            'approval_consumed',
            'permission request was already answered',
            null,
            { session: archived.session, turn: archived.turn },
          );
        }
        return failure(
          'paused',
          'unknown_permission_request',
          'permission request did not originate from an active managed broker',
        );
      }
      if (
        publicPermissionFingerprint(request)
          !== publicPermissionFingerprint(pending.request)
      ) {
        return failure(
          'paused',
          'permission_binding_mismatch',
          'permission request binding changed after issuance',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      if (
        decision.trustedChannel !== true
        || decision.actor?.kind !== 'user'
        || decision.actor?.authenticated !== true
        || decision.actor?.id !== pending.session.userId
      ) {
        return failure(
          'unauthorized',
          'unauthorized',
          'only the trusted Relay user channel may answer the Claude broker',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      if (pending.request.status === 'expired') {
        return failure(
          'paused',
          'approval_expired',
          'permission request expired before the user decision',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      if (pending.consumedAt || pending.request.status !== 'pending') {
        return failure(
          'paused',
          'approval_consumed',
          'permission request was already answered',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      if (!pending.turn || pending.turn.finished) {
        return failure(
          'stale_turn',
          'stale_turn',
          'permission request belongs to a turn that is no longer active',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      if (!['allow', 'deny'].includes(decision.decision)) {
        return failure(
          'invalid_request',
          'invalid_decision',
          'permission decision must be allow or deny',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      if (providerTerminalObserved(pending.turn)) {
        return failure(
          'error',
          'provider_terminal_before_authorization',
          'Claude produced an official terminal result before the user authorization',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      if (Date.now() >= pending.request.expiresAt) {
        if (resolvePermission(pending, {
          status: 'expired',
          decision: 'deny',
          message: 'Denied because the Relay permission approval expired',
        })) {
          notifyTurn(pending.turn);
        }
        return failure(
          'paused',
          'approval_expired',
          'permission request expired before the user decision',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      if (
        decision.runId !== pending.request.runId
        || decision.turnId !== pending.request.turnId
        || !nonEmptyString(decision.approvalId)
        || decision.grantVersion !== pending.request.grantVersion
        || decision.actionDigest !== pending.request.actionDigest
        || decision.expiresAt !== pending.request.expiresAt
        || (
          decision.providerActionDigest !== undefined
          && decision.providerActionDigest !== pending.request.providerActionDigest
        )
      ) {
        return failure(
          'paused',
          'permission_binding_mismatch',
          'user decision does not match the active run, turn, grant, expiry, or parameters',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }

      const eventCursor = pending.turn.events.length;
      if (!resolvePermission(pending, {
        status: decision.decision === 'allow' ? 'allowed' : 'denied',
        decision: decision.decision,
        message: denyMessage,
      })) {
        return failure(
          'paused',
          'approval_consumed',
          'permission request was already answered',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      pending.armResponseDelivery();
      const delivery = await pending.responseDelivered;
      if (!delivery.ok) {
        return failure(
          'effect_unknown',
          'permission_response_not_written',
          delivery.written
            ? 'permission response was not bound to the official request'
            : 'permission response was not written to a live Claude broker socket',
          delivery,
          { session: pending.session, turn: pending.turn },
        );
      }
      const eventsBeforeDelivery = pending.turn.events.slice(eventCursor);
      if (
        pending.turn.finished === true
        || pending.turn.processDone?.exited === true
        || eventsBeforeDelivery.some((event) => event?.type === 'result')
      ) {
        return failure(
          'effect_unknown',
          'provider_terminal_before_delivery',
          'Claude reached an official terminal result before response delivery was confirmed',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      notifyTurn(pending.turn);
      const continued = await waitForTurnState(pending.session, pending.turn);
      // A new MCP request can race the first socket's write callback. Results
      // observed before confirmed delivery have already been rejected above.
      const continuationEvents = pending.turn.events.slice(eventCursor);
      const newPermission = continuationEvents.some((event) => (
        event?.type === 'permission_request'
        && event.data?.permissionRequestId !== pending.request.permissionRequestId
      ));
      const newSuccessfulResult = continuationEvents.some(
        (event) => event?.type === 'result',
      );
      const providerAccepted = continued.ok === true && (
        (continued.status === 'completed' && newSuccessfulResult)
        || (
          continued.status === 'permission_required'
          && newPermission
        )
      );
      if (providerAccepted) {
        recordAuthorizationAck(pending, decision);
      } else if (continued.status === 'completed') {
        return failure(
          'effect_unknown',
          'provider_terminal_without_post_authorization_evidence',
          'Claude completion was produced before the provider accepted the delivered decision',
          null,
          { session: pending.session, turn: pending.turn },
        );
      }
      const continuedEvents = continued.status === 'permission_required'
        ? permissionEventsForRequests(
            pending.turn,
            continued.permissionRequests || [],
          )
        : pending.turn.events.slice(eventCursor);
      return {
        ...continued,
        ...(continued.status === 'error' ? { status: 'effect_unknown' } : {}),
        events: clone(continuedEvents),
      };
    },

    probeTurn: observations.probeTurn,

    async cancelTurn(candidateTurn) {
      if (!candidateTurn || candidateTurn.adapterId !== adapter.adapterId) {
        return failure(
          'invalid_request',
          'invalid_request',
          'turn belongs to another adapter',
        );
      }
      const record = sessionRecordForTurn(candidateTurn);
      if (!record) {
        return failure(
          'invalid_request',
          'unknown_turn',
          'turn is not bound to a managed Claude session',
          null,
          { turn: candidateTurn },
        );
      }
      const session = record.session;
      const turn = session.activeTurn?.turnId === candidateTurn.turnId
        ? session.activeTurn
        : session.turns.find((item) => item.turnId === candidateTurn.turnId);
      if (
        !turn
        || turn.runId !== session.runId
        || turn.nodeId !== (candidateTurn.nodeId ?? turn.nodeId)
        || turn.sessionId !== (candidateTurn.sessionId ?? turn.sessionId)
      ) {
        return failure(
          'invalid_request',
          'turn_binding_mismatch',
          'turn binding does not match the managed Claude session',
          null,
          { session, turn: turn || candidateTurn },
        );
      }
      const runtime = turnRuntime.get(turnRuntimeKey(turn.runId, turn.turnId));
      if (turn.finished === true && turn.processDone?.exited === true) {
        return success('terminated', {
          result: turn.result,
          session,
          turn,
          termination: {
            requested: false,
            ...clone(turn.processDone),
            mcpClosed: turn.mcpClosed === true,
          },
        });
      }
      if (!runtime || !runtime.processControl) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'turn has no live process evidence for cancellation',
          null,
          { session, turn },
        );
      }

      turn.cancellationRequested = true;
      resolvePendingForTurn(
        turn,
        'denied',
        'Denied because the Relay turn was cancelled',
        'turn_cancelled',
      );
      notifyTurn(turn);
      runtime.processControl.terminate('cancelled');
      runtime.controller.abort();

      let timedOut = false;
      let timeout = null;
      try {
        await Promise.race([
          runtime.runPromise.then(() => 'terminated').catch(() => 'failed'),
          new Promise((resolve) => {
            timeout = setTimeout(() => {
              timedOut = true;
              resolve('timeout');
            }, terminationGraceMs + 3000);
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
      await runtime.broker.close().catch(() => {});
      const evidence = {
        requested: true,
        ...clone(turn.processDone || runtime.processControl.evidence()),
        stopReason: 'cancelled',
        mcpClosed: turn.mcpClosed === true,
      };
      if (
        timedOut
        || turn.finished !== true
        || evidence.exited !== true
      ) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'process termination was not observed within the bounded cancellation window',
          evidence,
          { session, turn },
        );
      }
      return success('terminated', {
        result: turn.result,
        session,
        turn,
        termination: evidence,
      });
    },

    async closeSession(incomingSession) {
      const record = sessionRecord(incomingSession);
      if (!record || !sessionBindingMatches(incomingSession, record)) {
        return failure('invalid_request', 'invalid_session', 'managed session is unavailable');
      }
      const session = record.session;
      let cancellation = null;
      if (session.activeTurn) {
        cancellation = await adapter.cancelTurn(session.activeTurn);
        if (!cancellation.ok) {
          return {
            ...cancellation,
            session,
            turn: session.activeTurn,
          };
        }
      }
      session.activeTurn = null;
      session.closed = true;
      return success('closed', {
        result: {
          officialRef: session.officialRef,
          persisted: Boolean(session.officialRef),
          cancellation,
        },
        session,
      });
    },
  };

  const authority = Object.freeze({
    kind: 'claude-permission-host',
    adapterId: adapter.adapterId,
    operations: Object.freeze([...(currentCapability?.operations || [])]),
  });
  adapter.createRestrictedFacade = (allowedOperations) => {
    const facade = createAdapterCapabilityFacade(
      adapter,
      currentCapability,
      allowedOperations,
    );
    REGISTERED_CLAUDE_ADAPTERS.set(facade, Object.freeze({
      kind: authority.kind,
      adapterId: authority.adapterId,
      operations: Object.freeze([...new Set(allowedOperations)]),
    }));
    return facade;
  };
  const frozen = Object.freeze(adapter);
  REGISTERED_CLAUDE_ADAPTERS.set(frozen, authority);
  return frozen;
};

export const registeredClaudePermissionHostAdapterAuthority = (adapter) =>
  adapter && typeof adapter === 'object'
    ? REGISTERED_CLAUDE_ADAPTERS.get(adapter) || null
    : null;

if (
  isMainEntry(import.meta)
  && process.argv.slice(2).includes('--mcp-broker')
) {
  await runPermissionMcpBroker();
}
