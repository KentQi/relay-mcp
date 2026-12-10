import { randomUUID } from 'node:crypto';
import { ADAPTER_OPERATIONS } from '../contract.mjs';
import { createCliAdapter } from './registry.mjs';

export const CLAUDE_DEFAULT_BINARY = '/Users/kent/.local/bin/claude';

export const createClaudeAdapter = (options = {}) =>
  createCliAdapter({
    adapterId: 'claude-code',
    binary: options.binary || CLAUDE_DEFAULT_BINARY,
    version: '2.1.325',
    evidenceRef: 'p0:claude:stream-json-429',
    supportsEffort: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    operations: ADAPTER_OPERATIONS.filter((operation) => operation !== 'respondPermission'),
    nativeResumeAvailable: true,
    runCommand: options.runCommand,
    env: options.env,
    cwd: options.cwd,
    profile: {
      status: 'capability_unavailable',
      verified: false,
      message: 'P0 structured session reached HTTP 429 Token Plan exhaustion',
      ...(options.profile || {}),
      operations: (options.profile?.operations || ADAPTER_OPERATIONS)
        .filter((operation) => operation !== 'respondPermission'),
    },
    buildStartArgs({ session, prompt }) {
      const sessionId = session.relaySessionId || randomUUID();
      const args = [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--session-id',
        sessionId,
        '--permission-mode',
        'manual',
        '--permission-prompts',
        'host',
      ];
      if (session.model) args.push('--model', session.model);
      if (session.effort) args.push('--effort', session.effort);
      return args;
    },
    buildResumeArgs({ session, prompt, officialRef }) {
      const args = [
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--resume',
        officialRef,
        '--permission-mode',
        'manual',
        '--permission-prompts',
        'host',
      ];
      if (session.model) args.push('--model', session.model);
      if (session.effort) args.push('--effort', session.effort);
      return args;
    },
  });
