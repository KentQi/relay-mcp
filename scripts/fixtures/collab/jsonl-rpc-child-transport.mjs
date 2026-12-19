import { spawn } from 'node:child_process';
import { createJsonlRpc } from '../../../src/engines/collab/adapters/jsonl-rpc.mjs';

export const createJsonlRpcChildTransport = (options = {}) => {
  const command = typeof options.command === 'string'
    ? options.command.trim()
    : '';
  if (!command) throw new TypeError('fixture transport requires a command');
  if (
    !Array.isArray(options.args)
    || options.args.some((arg) => typeof arg !== 'string')
  ) {
    throw new TypeError('fixture transport args must be an array of strings');
  }
  const child = spawn(command, options.args, {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  return createJsonlRpc({
    ...options,
    child,
    command,
    args: options.args,
  });
};

export const createJsonlRpcChildTransportFactory = ({
  command,
  args = [],
  env,
} = {}) => (options = {}) =>
  createJsonlRpcChildTransport({
    ...options,
    command: options.command || command,
    args: options.args || args,
    env: options.env || env,
  });
