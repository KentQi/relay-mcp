import { spawnJsonlRpc } from './jsonl-rpc.mjs';
import { minimalAdapterEnvironment } from './registry.mjs';

export const ACP_JSONL_OPTIONS = Object.freeze({ jsonRpc2: true, orderedNotifications: true });
export const KIMI_ACP_STDIO_ARGS = Object.freeze(['acp']);

const createStdioTransport = (options = {}, spawnTransport) => {
  const {
    binary,
    cwd,
    env,
    executionFence,
    maxLineBytes,
    maxStderrBytes,
    requestTimeoutMs,
    closeTimeoutMs,
    maxPendingNotifications,
    onRequest,
    onNotification,
    onProtocolError,
    onError,
  } = options;
  const command = typeof binary === 'string' ? binary.trim() : '';
  if (!command) {
    throw new TypeError('ACP stdio transport requires a binary');
  }
  return spawnTransport({
    command,
    args: KIMI_ACP_STDIO_ARGS,
    cwd,
    env: minimalAdapterEnvironment(env),
    executionFence,
    maxLineBytes,
    maxStderrBytes,
    requestTimeoutMs,
    closeTimeoutMs,
    ...ACP_JSONL_OPTIONS,
    maxPendingNotifications,
    onRequest,
    onNotification,
    onProtocolError,
    onError,
  });
};

export const createAcpStdioTransport = (options = {}) =>
  createStdioTransport(options, spawnJsonlRpc);

export const createKimiAcpStdioTransport = createAcpStdioTransport;
