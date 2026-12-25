import { spawnJsonlRpc } from './jsonl-rpc.mjs';
import { minimalAdapterEnvironment } from './registry.mjs';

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
    throw new TypeError('Kimi ACP stdio transport requires a binary');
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
    orderedNotifications: true,
    maxPendingNotifications,
    onRequest,
    onNotification,
    onProtocolError,
    onError,
  });
};

export const createKimiAcpStdioTransport = (options = {}) =>
  createStdioTransport(options, spawnJsonlRpc);
