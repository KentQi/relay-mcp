import {
  chmod,
  mkdtemp,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const createFakeClaudeOfficialHost = async (
  testContext,
  scenario,
  { version = '2.1.325' } = {},
) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'relay-claude-host-test-'));
  const binary = path.join(directory, 'claude.mjs');
  await writeFile(binary, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import process from 'node:process';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write(${JSON.stringify(`${version} (Claude Code)`) } + '\\n');
  process.exit(0);
}
if (process.env.RELAY_FAKE_PROVIDER_MARKER) {
  writeFileSync(process.env.RELAY_FAKE_PROVIDER_MARKER, 'provider-start');
}
if (process.env.RELAY_FAKE_IGNORE_SIGTERM === '1') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}

const valueAfter = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const sessionId =
  valueAfter('--session-id')
  || valueAfter('--resume')
  || '9fbb2f00-bf9b-468f-a7bb-44a9ac62b0fc';
const config = JSON.parse(valueAfter('--mcp-config') || '{}');
const servers = Object.entries(config.mcpServers || {});
if (servers.length !== 1) throw new Error('expected exactly one MCP server');
const [serverName, server] = servers[0];
const broker = spawn(server.command, server.args, {
  env: { ...process.env, ...server.env },
  stdio: ['pipe', 'pipe', 'inherit'],
});
let nextId = 1;
let buffer = '';
const waiting = new Map();

broker.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const newline = buffer.indexOf('\\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const pending = waiting.get(message.id);
    if (!pending) continue;
    waiting.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result);
  }
});

const request = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, { resolve, reject });
  broker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
});

const run = async () => {
  const initialized = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'fake-claude-cli', version: '2.1.325' },
  });
  broker.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  }) + '\\n');
  const listed = await request('tools/list', {});
  const toolName = listed.tools[0].name;
  emit({ type: 'system', subtype: 'init', session_id: sessionId });
  if (process.env.RELAY_FAKE_CLAUDE_SCENARIO === 'hang') {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  const calls = [];
  const callPermission = async (input) => {
    const result = await request('tools/call', {
      name: toolName,
      arguments: {
        tool_name: 'Read',
        input,
        tool_use_id: 'toolu-' + (calls.length + 1),
      },
    });
    calls.push(result);
    return result;
  };
  await callPermission({ file_path: process.cwd() + '/a.txt' });
  if (process.env.RELAY_FAKE_CLAUDE_SCENARIO === 'two-reads') {
    await callPermission({ file_path: process.cwd() + '/b.txt' });
  }
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify({
      outcome: process.env.RELAY_FAKE_OUTCOME || 'propose',
      initialized,
      listed,
      serverName,
      calls,
    }),
    session_id: sessionId,
    stop_reason: 'end_turn',
    permission_denials: [],
  });
  broker.stdin.end();
  await new Promise((resolve) => broker.once('close', resolve));
};

run().then(
  () => process.exit(0),
  (error) => {
    emit({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: JSON.stringify({ error: error.message }),
      session_id: sessionId,
      permission_denials: [],
    });
    broker.kill();
    process.exit(1);
  },
);
`, 'utf8');
  await chmod(binary, 0o755);
  testContext.after(() => rm(directory, { recursive: true, force: true }));
  return { binary, scenario };
};
