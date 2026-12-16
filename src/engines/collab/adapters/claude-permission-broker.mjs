import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, rmdir, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { collabConstraintsDigest } from '../contract.mjs';
import { preparePrivateEndpoint } from '../platform.mjs';
import {
  isNativeWindows,
} from '../windows-security.mjs';
import { createWindowsNamedPipeServer } from '../windows-pipe-proxy.mjs';
import {
  createWindowsPipeChallenge,
  isWindowsPipeChallenge,
  verifyWindowsPipeServerProof,
  windowsPipeServerProof,
} from '../windows-pipe-auth.mjs';

export const RELAY_PERMISSION_MCP_PROTOCOL_VERSION = '2025-06-18';
export const RELAY_PERMISSION_MCP_SERVER_VERSION = '1.0.0';
export const RELAY_PERMISSION_FRAME_LIMIT_VERSION = 1;
export const RELAY_PERMISSION_DEFAULT_CALL_TIMEOUT_MS = 300_000;

const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_PARSE_ERROR = -32700;
const MAX_FRAME_BYTES = 512 * 1024;
const safeMessage = (error) => error?.message || String(error);

const writeMessage = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const writeResult = (id, result) => {
  writeMessage({ jsonrpc: '2.0', id, result });
};

const writeError = (id, code, message) => {
  writeMessage({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  });
};

const toolDefinition = (toolName) => ({
  name: toolName,
  description: 'Request a Relay-authenticated decision for one Claude tool invocation.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string' },
      input: { type: 'object' },
    },
    required: ['tool_name', 'input'],
    additionalProperties: true,
  },
});

const tokenDigest = (token) =>
  createHash('sha256').update(String(token || ''), 'utf8').digest();

const tokensMatch = (expected, actual) => {
  const left = tokenDigest(expected);
  const right = tokenDigest(actual);
  return timingSafeEqual(left, right);
};

const deniedToolResult = (message = 'Relay permission broker denied the request') => ({
  content: [{
    type: 'text',
    text: JSON.stringify({ behavior: 'deny', message }),
  }],
  isError: true,
});

const isValidPermissionArguments = (value) =>
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && typeof value.tool_name === 'string'
  && value.tool_name !== ''
  && value.input
  && typeof value.input === 'object'
  && !Array.isArray(value.input);

const connectPermissionSocket = ({
  socketPath,
  payload,
  timeoutMs = RELAY_PERMISSION_DEFAULT_CALL_TIMEOUT_MS,
}) =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let buffer = '';
    let settled = false;
    const requiresPeerProof = isNativeWindows();
    const token = typeof payload?.token === 'string' ? payload.token : '';
    const challenge = requiresPeerProof ? createWindowsPipeChallenge() : null;
    let awaitingPeerProof = requiresPeerProof;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      if (awaitingPeerProof) {
        socket.write(`${JSON.stringify({
          protocolVersion: RELAY_PERMISSION_FRAME_LIMIT_VERSION,
          pipeAuthChallenge: challenge,
        })}\n`);
        return;
      }
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_FRAME_BYTES) {
        finish(new Error('Relay permission broker response exceeded the frame limit'));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      if (awaitingPeerProof) {
        awaitingPeerProof = false;
        let proof;
        try {
          proof = JSON.parse(buffer.slice(0, newline).trim());
        } catch (error) {
          finish(error);
          return;
        }
        if (!verifyWindowsPipeServerProof(token, challenge, proof?.authProof)) {
          finish(new Error('Relay permission broker pipe peer did not prove private endpoint ownership'));
          return;
        }
        buffer = buffer.slice(newline + 1);
        socket.write(`${JSON.stringify(payload)}\n`);
        return;
      }
      const line = buffer.slice(0, newline).trim();
      try {
        const response = JSON.parse(line);
        if (response.error) {
          finish(new Error(response.error.message || 'Relay permission broker failed'));
        } else {
          finish(null, response.result);
        }
      } catch (error) {
        finish(error);
      }
    });
    socket.on('timeout', () => finish(new Error('Relay permission broker timed out')));
    socket.on('error', (error) => finish(error));
    socket.on('close', () => {
      if (!settled) finish(new Error('Relay permission broker closed without a response'));
    });
  });

const dispatchRequest = async (message, state) => {
  const hasId = Object.hasOwn(message || {}, 'id');
  if (
    !message
    || typeof message !== 'object'
    || Array.isArray(message)
    || message.jsonrpc !== '2.0'
    || typeof message.method !== 'string'
  ) {
    if (hasId || !message) {
      writeError(message?.id, JSON_RPC_INVALID_REQUEST, 'invalid request');
    }
    return;
  }
  if (message.method === 'initialize') {
    writeResult(message.id, {
      protocolVersion:
        message.params?.protocolVersion || RELAY_PERMISSION_MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: {
        name: state.serverName,
        version: RELAY_PERMISSION_MCP_SERVER_VERSION,
      },
    });
    state.initialized = true;
    return;
  }
  if (message.method === 'notifications/initialized') {
    state.clientInitialized = true;
    return;
  }
  if (message.method === 'tools/list') {
    if (!state.initialized) {
      writeError(message.id, JSON_RPC_INVALID_REQUEST, 'initialize must complete first');
      return;
    }
    writeResult(message.id, {
      tools: [toolDefinition(state.toolName)],
    });
    return;
  }
  if (message.method === 'tools/call') {
    if (!state.initialized) {
      writeError(message.id, JSON_RPC_INVALID_REQUEST, 'initialize must complete first');
      return;
    }
    if (
      message.params?.name !== state.toolName
      || !isValidPermissionArguments(message.params?.arguments)
    ) {
      writeError(message.id, JSON_RPC_INVALID_PARAMS, 'invalid Relay permission tool call');
      return;
    }
    if (!state.socketPath || !state.token || !state.identityOk) {
      writeResult(message.id, deniedToolResult(
        'Relay permission broker is missing its managed turn identity',
      ));
      return;
    }
    const input = message.params.arguments.input;
    const toolName = message.params.arguments.tool_name;
    try {
      const result = await connectPermissionSocket({
        socketPath: state.socketPath,
        timeoutMs: state.callTimeoutMs,
        payload: {
          protocolVersion: RELAY_PERMISSION_FRAME_LIMIT_VERSION,
          token: state.token,
          serverName: state.serverName,
          mcpToolName: state.toolName,
          runId: state.runId,
          nodeId: state.nodeId,
          sessionId: state.sessionId,
          turnId: state.turnId,
          requestedToolName: toolName,
          input,
          mcpToolUseId: message.params.arguments.tool_use_id || null,
          actionDigest: collabConstraintsDigest({
            tool_name: toolName,
            input,
          }),
        },
      });
      writeResult(message.id, result);
    } catch (error) {
      writeResult(message.id, deniedToolResult(
        `Relay permission broker unavailable: ${error?.message || String(error)}`,
      ));
    }
    return;
  }
  writeError(
    message.id,
    JSON_RPC_METHOD_NOT_FOUND,
    `method not found: ${String(message.method || '')}`,
  );
};

export const runPermissionMcpBroker = async ({
  stdin = process.stdin,
  serverName = process.env.RELAY_CLAUDE_PERMISSION_SERVER,
  toolName = process.env.RELAY_CLAUDE_PERMISSION_TOOL,
} = {}) => {
  const socketPath = process.env.RELAY_CLAUDE_PERMISSION_SOCKET || null;
  const token = process.env.RELAY_CLAUDE_PERMISSION_TOKEN || null;
  const runId = process.env.RELAY_CLAUDE_PERMISSION_RUN || null;
  const nodeId = process.env.RELAY_CLAUDE_PERMISSION_NODE || null;
  const sessionId = process.env.RELAY_CLAUDE_PERMISSION_SESSION || null;
  const turnId = process.env.RELAY_CLAUDE_PERMISSION_TURN || null;
  const state = {
    serverName: String(serverName || 'relay_permission'),
    toolName: String(toolName || 'decide'),
    socketPath,
    token,
    runId,
    nodeId,
    sessionId,
    turnId,
    identityOk: Boolean(socketPath && token && runId && nodeId && sessionId && turnId),
    initialized: false,
    clientInitialized: false,
    callTimeoutMs: Number(process.env.RELAY_CLAUDE_PERMISSION_TIMEOUT_MS)
      || RELAY_PERMISSION_DEFAULT_CALL_TIMEOUT_MS,
  };
  let pending = '';
  let discarding = false;
  const processLine = async (line) => {
    const value = line.trim();
    if (!value) return;
    let message;
    try {
      message = JSON.parse(value);
    } catch {
      writeError(null, JSON_RPC_PARSE_ERROR, 'parse error');
      return;
    }
    const hasId = Object.hasOwn(message || {}, 'id');
    const isNotification =
      typeof message?.method === 'string'
      && message.method.startsWith('notifications/');
    if (isNotification || hasId) await dispatchRequest(message, state);
  };
  stdin.setEncoding('utf8');
  for await (const chunk of stdin) {
    pending += chunk.toString('utf8');
    if (discarding) {
      const newline = pending.indexOf('\n');
      if (newline < 0) {
        pending = '';
        continue;
      }
      pending = pending.slice(newline + 1);
      discarding = false;
    }
    for (;;) {
      const newline = pending.indexOf('\n');
      if (newline < 0) break;
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) {
        writeError(null, JSON_RPC_INVALID_REQUEST, 'request exceeded the frame limit');
        continue;
      }
      await processLine(line);
    }
    if (Buffer.byteLength(pending, 'utf8') > MAX_FRAME_BYTES) {
      writeError(null, JSON_RPC_INVALID_REQUEST, 'request exceeded the frame limit');
      pending = '';
      discarding = true;
    }
  }
  if (!discarding) await processLine(pending);
};

const readSingleFrame = (socket, onValue, onError, { peerAuthToken = null } = {}) => {
  let buffer = '';
  let peerProofSent = false;
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > MAX_FRAME_BYTES) {
      onError(new Error('permission request exceeded the frame limit'));
      socket.destroy();
      return;
    }
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const frame = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let value;
      try {
        value = JSON.parse(frame);
      } catch (error) {
        onError(error);
        return;
      }
      if (
        isNativeWindows()
        && !peerProofSent
        && peerAuthToken
        && value
        && typeof value === 'object'
        && !Object.hasOwn(value, 'token')
        && Object.hasOwn(value, 'pipeAuthChallenge')
      ) {
        if (!isWindowsPipeChallenge(value.pipeAuthChallenge)) {
          onError(new Error('invalid permission broker pipe auth challenge'));
          return;
        }
        peerProofSent = true;
        socket.write(`${JSON.stringify({
          ok: true,
          authProof: windowsPipeServerProof(peerAuthToken, value.pipeAuthChallenge),
        })}\n`);
        continue;
      }
      onValue(value);
      return;
    }
  });
  socket.on('error', onError);
};

const expectedIdentityMatches = (payload, identity) =>
  payload?.protocolVersion === RELAY_PERMISSION_FRAME_LIMIT_VERSION
  && payload.serverName === identity.serverName
  && payload.mcpToolName === identity.toolName
  && payload.runId === identity.runId
  && payload.nodeId === identity.nodeId
  && payload.sessionId === identity.sessionId
  && payload.turnId === identity.turnId
  && identity.allowedTools.includes(payload.requestedToolName)
  && payload.actionDigest === collabConstraintsDigest({
    tool_name: payload.requestedToolName,
    input: payload.input,
  });

const cleanupFailure = (code, message, cause = null) =>
  Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });

const captureDirectoryIdentity = async (directory) => {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw cleanupFailure(
      'permission_broker_cleanup_identity_mismatch',
      'permission broker generation directory is not a real directory',
    );
  }
  return Object.freeze({
    dev: info.dev,
    ino: info.ino,
    birthtimeMs: info.birthtimeMs,
  });
};

const directoryIdentityMatches = (expected, actual) =>
  expected.dev === actual.dev
  && expected.ino === actual.ino
  && expected.birthtimeMs === actual.birthtimeMs;

const unlinkKnownFile = async (target) => {
  try {
    await unlink(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw cleanupFailure(
      'permission_broker_cleanup_failed',
      `cannot remove permission broker file ${target}`,
      error,
    );
  }
};

export const createPermissionBroker = async ({
  identity,
  token,
  onPermission,
  connectionTimeoutMs = 600_000,
  endpointRoot = null,
  endpointTtlMs = null,
  runtimeBaseDir = null,
} = {}) => {
  if (
    !identity
    || typeof onPermission !== 'function'
    || typeof token !== 'string'
    || token === ''
  ) {
    throw new TypeError('permission broker requires identity, token, and onPermission');
  }
  const normalizedIdentity = {
    serverName: String(identity.serverName),
    toolName: String(identity.toolName),
    runId: String(identity.runId),
    nodeId: String(identity.nodeId),
    sessionId: String(identity.sessionId),
    turnId: String(identity.turnId),
    allowedTools: [...(identity.allowedTools || [])],
  };
  const boundedConnectionTimeoutMs = Number.isFinite(connectionTimeoutMs)
    ? Math.max(25, Math.min(connectionTimeoutMs, 3_600_000))
    : 600_000;
  const boundedEndpointTtlMs = Number.isFinite(endpointTtlMs)
    ? Math.max(25, Math.min(endpointTtlMs, 3_600_000))
    : Math.min(3_600_000, boundedConnectionTimeoutMs + 60_000);
  const endpoint = await preparePrivateEndpoint({
    namespace: 'relay-claude-permission',
    rootSource: endpointRoot || JSON.stringify(normalizedIdentity),
    generation: randomUUID(),
    runtimeBaseDir,
    perGeneration: true,
    expiresAt: new Date(Date.now() + boundedEndpointTtlMs),
  });
  const directory = endpoint.runtimeDir;
  const socketPath = endpoint.socketPath;
  const statePath = path.join(directory, 'state.json');
  const directoryIdentity = await captureDirectoryIdentity(directory);
  const cleanupCreatedDirectory = async () => {
    let current;
    try {
      current = await lstat(directory);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw cleanupFailure(
        'permission_broker_cleanup_failed',
        'cannot inspect permission broker generation directory',
        error,
      );
    }
    if (
      current.isSymbolicLink()
      || !current.isDirectory()
      || !directoryIdentityMatches(directoryIdentity, current)
    ) {
      throw cleanupFailure(
        'permission_broker_cleanup_identity_mismatch',
        'permission broker generation directory identity changed before cleanup',
      );
    }
    await unlinkKnownFile(statePath);
    if (process.platform !== 'win32') await unlinkKnownFile(socketPath);
    try {
      await rmdir(directory);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw cleanupFailure(
        'permission_broker_cleanup_failed',
        'permission broker generation directory is not empty or cannot be removed',
        error,
      );
    }
  };
  await writeFile(
    statePath,
    `${JSON.stringify({
      version: RELAY_PERMISSION_FRAME_LIMIT_VERSION,
      socketPath,
      tokenDigest: tokenDigest(token).toString('hex'),
      identity: normalizedIdentity,
      endpointIdentity: endpoint.endpointIdentity,
      pid: process.pid,
      createdAt: new Date().toISOString(),
    })}\n`,
    { mode: 0o600 },
  );
  await chmod(statePath, 0o600);
  const sockets = new Set();
  let closing = null;
  let server = null;
  const handleConnection = (socket) => {
    sockets.add(socket);
    socket.setTimeout(boundedConnectionTimeoutMs, () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    let handled = false;
    const respondError = (
      code = 'denied',
      message = 'Relay permission broker denied the request',
    ) => {
      if (!socket.destroyed) {
        socket.end(`${JSON.stringify({
          error: {
            code,
            message,
          },
        })}\n`);
      }
    };
    const reject = () => {
      if (handled) return;
      handled = true;
      respondError();
    };
    readSingleFrame(
      socket,
      async (payload) => {
        if (handled) return;
        handled = true;
        if (
          Date.now() >= Date.parse(endpoint.endpointIdentity.expiresAt)
          || !endpoint.endpointIdentity.localOnly
        ) {
          respondError('endpoint_expired', 'Relay permission broker endpoint has expired');
          return;
        }
        if (
          !tokensMatch(token, payload?.token)
          || !expectedIdentityMatches(payload, normalizedIdentity)
        ) {
          respondError();
          return;
        }
        let responseWrite = null;
        let responseWriteStarted = false;
        let responseWriteObserver = null;
        const reportResponseWrite = (written, error = null) => {
          if (responseWrite) return;
          const toolUseId = typeof payload.mcpToolUseId === 'string'
            && payload.mcpToolUseId !== ''
            ? payload.mcpToolUseId
            : null;
          responseWrite = {
            written: written === true,
            toolUseId,
            officialRequestId: toolUseId,
            error: error ? safeMessage(error) : null,
          };
          try {
            responseWriteObserver?.(responseWrite);
          } catch {
            // Delivery observers cannot change the managed permission response.
          }
        };
        socket.once('close', () => {
          reportResponseWrite(
            false,
            responseWriteStarted
              ? 'socket_closed_before_write_completion'
              : 'socket_closed_before_write',
          );
        });
        const observeResponseWrite = (observer) => {
          if (typeof observer !== 'function') return;
          responseWriteObserver = observer;
          if (!responseWrite) return;
          try {
            observer(responseWrite);
          } catch {
            // Delivery observers cannot change the managed permission response.
          }
        };
        try {
          const result = await onPermission({
            tool_name: payload.requestedToolName,
            input: structuredClone(payload.input),
            tool_use_id: payload.mcpToolUseId || null,
          }, observeResponseWrite);
          if (!socket.destroyed) {
            responseWriteStarted = true;
            socket.write(`${JSON.stringify({ result })}\n`, (error) => {
              reportResponseWrite(!error && !socket.destroyed, error);
              if (!socket.destroyed) socket.end();
            });
          } else {
            reportResponseWrite(false, 'socket_closed_before_write');
          }
        } catch {
          reportResponseWrite(false, 'permission_response_failed');
          respondError();
        }
      },
      reject,
      { peerAuthToken: token },
    );
  };
  try {
    if (isNativeWindows()) {
      server = await createWindowsNamedPipeServer({
        pipeAddress: socketPath,
        onConnection: handleConnection,
      });
    } else {
      server = net.createServer(handleConnection);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => {
          server.off('error', reject);
          resolve();
        });
      });
      await chmod(socketPath, 0o600);
    }
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    if (server?.listening) {
      await new Promise((resolve) => server.close(() => resolve())).catch(() => {});
    }
    try {
      await cleanupCreatedDirectory();
    } catch (cleanupError) {
      error.cleanupError = cleanupError;
    }
    throw error;
  }
  return Object.freeze({
    socketPath,
    statePath,
    directory,
    directoryIdentity,
    endpointIdentity: endpoint.endpointIdentity,
    identity: normalizedIdentity,
    close() {
      if (closing) return closing;
      closing = (async () => {
        for (const socket of sockets) socket.destroy();
        if (server?.listening) {
          await new Promise((resolve) => server.close(() => resolve()))
            .catch(() => {});
        }
        await cleanupCreatedDirectory();
      })();
      return closing;
    },
  });
};
