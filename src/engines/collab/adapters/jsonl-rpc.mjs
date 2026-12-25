import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { isTrustedCollabExecutionFence } from '../execution-fence.mjs';

const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_MAX_PENDING_NOTIFICATIONS = 256;

export class JsonlRpcError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'JsonlRpcError';
    this.code = code;
    this.details = details;
  }
}

const boundedInteger = (value, fallback, minimum) =>
  Number.isSafeInteger(value) && value >= minimum ? value : fallback;

const idKey = (id) => `${typeof id}:${String(id)}`;

const delay = (milliseconds) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });

const asError = (value) =>
  value instanceof Error ? value : new Error(typeof value === 'string' ? value : 'JSONL RPC failure');

const trustedLaunch = ({ executionFence, command, args, cwd }) => {
  if (
    !isTrustedCollabExecutionFence(executionFence)
    || typeof executionFence.wrapInvocation !== 'function'
  ) {
    throw new TypeError('spawnJsonlRpc requires a trusted execution fence');
  }
  const invocation = executionFence.wrapInvocation({
    binary: command,
    args: [...args],
    cwd,
  });
  if (
    !invocation
    || typeof invocation.binary !== 'string'
    || invocation.binary.trim() === ''
    || !Array.isArray(invocation.args)
    || invocation.args.some((arg) => typeof arg !== 'string')
  ) {
    throw new TypeError('trusted execution fence returned an invalid launch invocation');
  }
  return {
    command: invocation.binary.trim(),
    args: [...invocation.args],
    env: {
      ...(executionFence.env || {}),
    },
    evidence: Object.freeze({
      backend: executionFence.backend,
      workspaceRoot: executionFence.workspaceRoot,
      writeScope: [...(executionFence.writeScope || [])],
    }),
  };
};

// Protocol handling is transport-agnostic. Only spawnJsonlRpc may create a
// production child, and it must do so through a branded execution fence.
export const createJsonlRpc = (options = {}) => {
  const child = options.child;
  if (
    !child
    || !child.stdin
    || !child.stdout
    || !child.stderr
    || typeof child.kill !== 'function'
    || typeof child.on !== 'function'
  ) {
    throw new TypeError('createJsonlRpc requires a child process with stdio streams');
  }
  const command = typeof options.command === 'string'
    ? options.command.trim()
    : String(child.spawnfile || '');
  const args = options.args === undefined
    ? [...(child.spawnargs || [])].slice(1)
    : options.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('createJsonlRpc args must be an array of strings');
  }
  const launch = options.launch ?? null;

  const maxLineBytes = boundedInteger(
    options.maxLineBytes,
    DEFAULT_MAX_LINE_BYTES,
    1,
  );
  const defaultRequestTimeoutMs = boundedInteger(
    options.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS,
    1,
  );
  const closeTimeoutMs = boundedInteger(
    options.closeTimeoutMs,
    DEFAULT_CLOSE_TIMEOUT_MS,
    1,
  );
  const maxStderrBytes = boundedInteger(
    options.maxStderrBytes,
    DEFAULT_MAX_STDERR_BYTES,
    1,
  );
  const orderedNotifications = options.orderedNotifications === true;
  const maxPendingNotifications = boundedInteger(
    options.maxPendingNotifications,
    DEFAULT_MAX_PENDING_NOTIFICATIONS,
    1,
  );

  const pending = new Map();
  // Reverse requests (including permission decisions) have no request timer.
  const writes = new Set();
  const signals = [];
  const decoder = new StringDecoder('utf8');
  let stdoutBuffer = '';
  let stderr = '';
  let nextRequestId = 1;
  let closing = false;
  let closed = false;
  let stdinClosed = false;
  let protocolError = null;
  let closePromise = null;
  let exitEvidence = null;
  let notificationActive = false;
  const notificationQueue = [];
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const rejectPending = (code, message, details = null) => {
    const error = new JsonlRpcError(code, message, details);
    for (const finish of writes) finish(error);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      clearTimeout(entry.graceTimer);
      entry.reject(error);
    }
    pending.clear();
    return error;
  };

  const sendMessage = async (message) => {
    if (closed || closing || !child.stdin.writable) {
      throw new JsonlRpcError('rpc_closed', 'JSONL RPC process is closed');
    }
    // ACP requires a JSON-RPC version on every frame. Codex app-server omits it.
    const frame = options.jsonRpc2 === true ? { ...message, jsonrpc: '2.0' } : message;
    const payload = `${JSON.stringify(frame)}\n`;
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        if (!writes.delete(finish)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        finish(new JsonlRpcError('write_timeout', 'JSONL RPC stdin write timed out'));
        // Delivery is indeterminate. Do not reuse a blocked transport.
        void close({ force: true });
      }, defaultRequestTimeoutMs);
      writes.add(finish);
      try {
        child.stdin.write(payload, (error) => {
          finish(error && new JsonlRpcError('write_failed', error.message));
        });
      } catch (error) {
        finish(new JsonlRpcError('write_failed', error.message));
      }
    });
  };

  const signalGroup = (name) => {
    signals.push(name);
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      try {
        child.kill(name);
      } catch {
        // Exit evidence remains authoritative when the process is already gone.
      }
    }
  };

  const completeExit = (exitCode, signal) => {
    if (exitEvidence) return;
    closed = true;
    stdinClosed ||= !child.stdin.writable;
    exitEvidence = {
      command,
      args: [...args],
      pid: child.pid ?? null,
      running: false,
      exited: true,
      exitCode: exitCode ?? null,
      signal: signal ?? null,
      closedAt: new Date().toISOString(),
      stdinClosed,
      signals: [...signals],
      stderr: stderr.slice(-maxStderrBytes),
      protocolError: protocolError
        ? {
            code: protocolError.code,
            message: protocolError.message,
          }
        : null,
      launch,
    };
    rejectPending('process_exited', `JSONL RPC process exited${exitCode === null ? '' : ` with code ${exitCode}`}`);
    resolveExit(exitEvidence);
  };

  const handleServerRequest = async (message) => {
    if (typeof options.onRequest !== 'function') {
      await sendMessage({
        id: message.id,
        error: {
          code: -32601,
          message: `Unsupported server request: ${message.method}`,
        },
      });
      return;
    }
    try {
      const result = await options.onRequest(message);
      if (result?.defer === true || closing || closed) return;
      await sendMessage({
        id: message.id,
        result: result === undefined ? {} : result,
      });
    } catch (error) {
      if (closing || closed) return;
      const failure = asError(error);
      await sendMessage({
        id: message.id,
        error: {
          code: Number.isInteger(failure.rpcCode) ? failure.rpcCode : -32603,
          message: failure.message,
          ...(failure.details ? { data: failure.details } : {}),
        },
      }).catch(() => {});
    }
  };

  const drainNotifications = async () => {
    if (notificationActive || closing || closed) return;
    notificationActive = true;
    try {
      while (!closing && !closed && notificationQueue.length > 0) {
        const notification = notificationQueue.shift();
        try {
          await options.onNotification(notification);
        } catch (error) {
          options.onError?.(asError(error));
        }
      }
    } finally {
      notificationActive = false;
      if (!closing && !closed && notificationQueue.length > 0) {
        void drainNotifications();
      }
    }
  };

  const dispatchMessage = (message) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new JsonlRpcError('invalid_message', 'JSONL RPC message must be an object');
    }
    if (typeof message.method === 'string' && Object.hasOwn(message, 'id')) {
      void handleServerRequest(message).catch((error) => options.onError?.(asError(error)));
      return;
    }
    if (Object.hasOwn(message, 'id')) {
      const entry = pending.get(idKey(message.id));
      if (!entry) return;
      pending.delete(idKey(message.id));
      clearTimeout(entry.timer);
      clearTimeout(entry.graceTimer);
      if (message.error !== undefined) {
        entry.reject(
          new JsonlRpcError(
            'rpc_error',
            message.error?.message || `JSONL RPC ${entry.method} failed`,
            message.error,
          ),
        );
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== 'string') {
      throw new JsonlRpcError('invalid_message', 'JSONL RPC message has neither result nor method');
    }
    if (typeof options.onNotification === 'function') {
      if (orderedNotifications) {
        if (notificationQueue.length >= maxPendingNotifications) {
          protocolFailure(
            'notification_backpressure',
            `JSONL RPC notification backlog exceeds maxPendingNotifications=${maxPendingNotifications}`,
          );
          return;
        }
        notificationQueue.push(message);
        void drainNotifications();
        return;
      }
      Promise.resolve(options.onNotification(message)).catch((error) => {
        options.onError?.(asError(error));
      });
    }
  };

  const protocolFailure = (code, message) => {
    if (protocolError) return;
    protocolError = new JsonlRpcError(code, message);
    options.onProtocolError?.(protocolError);
    rejectPending(code, message);
    void close({ force: true });
  };

  const processLine = (rawLine) => {
    if (protocolError) return;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === '') return;
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
      protocolFailure(
        'line_too_large',
        `JSONL RPC line exceeds ${maxLineBytes} bytes`,
      );
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      protocolFailure('invalid_json', 'JSONL RPC emitted a non-JSON line');
      return;
    }
    try {
      dispatchMessage(message);
    } catch (error) {
      protocolFailure(
        error?.code || 'invalid_message',
        error?.message || 'JSONL RPC emitted an invalid message',
      );
    }
  };

  const consumeStdout = (chunk) => {
    if (protocolError) return;
    stdoutBuffer += decoder.write(chunk);
    if (
      Buffer.byteLength(stdoutBuffer, 'utf8') > maxLineBytes
      && !stdoutBuffer.includes('\n')
    ) {
      protocolFailure(
        'line_too_large',
        `JSONL RPC line exceeds ${maxLineBytes} bytes`,
      );
      return;
    }
    let newline = stdoutBuffer.indexOf('\n');
    while (newline >= 0 && !protocolError) {
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      processLine(line);
      newline = stdoutBuffer.indexOf('\n');
    }
  };

  child.stdout.on('data', consumeStdout);
  child.stdout.on('end', () => {
    stdoutBuffer += decoder.end();
    if (!protocolError && stdoutBuffer.trim() !== '') processLine(stdoutBuffer);
    stdoutBuffer = '';
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
    if (Buffer.byteLength(stderr, 'utf8') > maxStderrBytes) {
      const encoded = Buffer.from(stderr, 'utf8');
      stderr = encoded.subarray(encoded.length - maxStderrBytes).toString('utf8');
    }
  });
  child.stdin.on('error', (error) => {
    if (!closing && !closed) {
      rejectPending('write_failed', error.message);
    }
  });
  child.stdin.on('close', () => {
    if (writes.size) rejectPending('write_failed', 'JSONL RPC stdin closed during write');
  });
  child.on('error', (error) => {
    options.onError?.(asError(error));
    completeExit(null, null);
  });
  child.on('close', completeExit);

  const waitForExit = (milliseconds) =>
    Promise.race([exitPromise, delay(milliseconds).then(() => null)]);

  const close = ({ force = false } = {}) => {
    if (closePromise) return closePromise;
    closing = true;
    notificationQueue.length = 0;
    rejectPending('rpc_closed', 'JSONL RPC process is closing');
    closePromise = (async () => {
      if (exitEvidence) return exitEvidence;
      if (!stdinClosed) {
        try {
          child.stdin.end();
        } catch {
          // The process may already have closed its stdin.
        }
        stdinClosed = true;
      }
      if (force) signalGroup('SIGTERM');
      let evidence = await waitForExit(closeTimeoutMs);
      if (!evidence) {
        if (!force) signalGroup('SIGTERM');
        evidence = await waitForExit(closeTimeoutMs);
      }
      if (!evidence) {
        signalGroup('SIGKILL');
        evidence = await waitForExit(Math.max(1000, closeTimeoutMs * 4));
      }
      return evidence || {
        ...exitEvidence,
        running: true,
        exited: false,
        stdinClosed,
        signals: [...signals],
      };
    })();
    return closePromise;
  };

  const request = async (method, params = {}, requestOptions = {}) => {
    if (closed || closing) {
      throw new JsonlRpcError('rpc_closed', 'JSONL RPC process is not accepting requests');
    }
    if (typeof method !== 'string' || method.trim() === '') {
      throw new TypeError('JSONL RPC request method is required');
    }
    let id = requestOptions.id;
    if (id == null) {
      do { id = nextRequestId++; } while (pending.has(idKey(id)));
    } else if (typeof id !== 'string' && !Number.isSafeInteger(id)) {
      throw new TypeError('JSONL RPC request ID must be a string or safe integer');
    } else if (pending.has(idKey(id))) {
      throw new JsonlRpcError('duplicate_request_id', 'JSONL RPC request ID is already pending');
    }
    const timeoutMs = boundedInteger(
      requestOptions.timeoutMs,
      defaultRequestTimeoutMs,
      1,
    );
    const timeoutNotification = requestOptions.timeoutNotification === undefined
      ? {
          method: '$/cancelRequest',
          params: { id, reason: 'timeout' },
        }
      : requestOptions.timeoutNotification;
    const timeoutGraceMs = Number.isSafeInteger(requestOptions.timeoutGraceMs)
      && requestOptions.timeoutGraceMs >= 0
      ? requestOptions.timeoutGraceMs
      : 0;
    const result = new Promise((resolve, reject) => {
      const expire = () => {
        if (!pending.delete(idKey(id))) return;
        reject(new JsonlRpcError('rpc_timeout', `JSONL RPC ${method} timed out after ${timeoutMs}ms`));
      };
      const timer = setTimeout(() => {
        if (!pending.has(idKey(id))) return;
        requestOptions.onTimeout?.();
        if (timeoutNotification !== false) {
          void sendMessage(timeoutNotification).catch(() => {});
        }
        if (timeoutGraceMs > 0) {
          const entry = pending.get(idKey(id));
          if (entry) entry.graceTimer = setTimeout(expire, timeoutGraceMs);
          return;
        }
        expire();
      }, timeoutMs);
      pending.set(idKey(id), {
        method,
        resolve,
        reject,
        timer,
        graceTimer: null,
      });
    });
    pending.get(idKey(id)).result = result;
    void result.catch(() => {});
    const write = sendMessage({ id, method, params });
    void write.catch(() => {});
    try {
      await Promise.race([write, result]);
    } catch (error) {
      const entry = pending.get(idKey(id));
      if (entry?.result === result) {
        pending.delete(idKey(id));
        clearTimeout(entry.timer);
        clearTimeout(entry.graceTimer);
        entry.reject(asError(error));
      }
    }
    return result;
  };

  const sendNotification = (method, params = {}) => {
    if (typeof method !== 'string' || method.trim() === '') {
      return Promise.reject(new TypeError('JSONL RPC notification method is required'));
    }
    return sendMessage({ method, params });
  };

  const respond = (id, result) => sendMessage({ id, result });

  const respondError = (id, error) =>
    sendMessage({
      id,
      error: {
        code: Number.isInteger(error?.code) ? error.code : -32603,
        message: error?.message || 'JSONL RPC server request failed',
        ...(error?.data !== undefined ? { data: error.data } : {}),
      },
    });

  return Object.freeze({
    command,
    args: [...args],
    pid: child.pid ?? null,
    request,
    sendNotification,
    notify: sendNotification,
    respond,
    respondError,
    close,
    getEvidence: () => exitEvidence || {
      command,
      args: [...args],
      pid: child.pid ?? null,
      running: !closed,
      exited: closed,
      stdinClosed,
      signals: [...signals],
      stderr: stderr.slice(-maxStderrBytes),
      protocolError: protocolError
        ? {
            code: protocolError.code,
            message: protocolError.message,
          }
        : null,
      launch,
    },
  });
};

export const spawnJsonlRpc = (options = {}) => {
  const command = typeof options.command === 'string' ? options.command.trim() : '';
  if (!command) throw new TypeError('spawnJsonlRpc requires command');
  const args = options.args === undefined ? [] : options.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('spawnJsonlRpc args must be an array of strings');
  }
  const launch = trustedLaunch({
    executionFence: options.executionFence,
    command,
    args,
    cwd: options.cwd,
  });
  const child = spawn(launch.command, launch.args, {
    cwd: options.cwd,
    env: {
      ...(options.env || {}),
      ...(launch.env || {}),
    },
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  return createJsonlRpc({
    ...options,
    child,
    command: launch.command,
    args: launch.args,
    launch: launch.evidence,
  });
};
