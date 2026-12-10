import { spawnJsonlRpc } from './jsonl-rpc.mjs';
import { minimalAdapterEnvironment } from './registry.mjs';

export const KIMI_ACP_STDIO_ARGS = Object.freeze(['acp']);

export const createKimiAcpStdioTransport = ({
  binary,
  cwd,
  env,
  maxLineBytes,
  maxStderrBytes,
  requestTimeoutMs,
  closeTimeoutMs,
  maxPendingNotifications,
  onRequest,
  onNotification,
  onProtocolError,
  onError,
} = {}) => {
  const command = typeof binary === 'string' ? binary.trim() : '';
  if (!command) {
    throw new TypeError('Kimi ACP stdio transport requires a binary');
  }
  return spawnJsonlRpc({
    command,
    args: KIMI_ACP_STDIO_ARGS,
    cwd,
    env: minimalAdapterEnvironment(env),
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
