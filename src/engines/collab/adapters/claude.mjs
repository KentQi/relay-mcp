import { randomUUID } from 'node:crypto';
import { ADAPTER_OPERATIONS } from '../contract.mjs';
import { createCliAdapter } from './registry.mjs';

export const CLAUDE_DEFAULT_BINARY = '/Users/kent/.local/bin/claude';
const SESSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const createClaudeAdapter = (options = {}) =>
  createCliAdapter({
    adapterId: 'claude-code',
    binary: options.binary || CLAUDE_DEFAULT_BINARY,
    version: '2.1.325',
    evidenceRef: 'p0:claude:stream-json-429',
    supportsEffort: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    normalizeSessionId: (value) => SESSION_UUID_RE.test(String(value || '')) ? String(value) : null,
    operations: ADAPTER_OPERATIONS.filter((operation) => operation !== 'respondPermission'),
    nativeResumeAvailable: options.nativeResumeAvailable ?? true,
    probeVerifier: options.probeVerifier,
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
      const sessionId = session.officialSessionSeed || randomUUID();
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
        'none',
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
        'none',
      ];
      if (session.model) args.push('--model', session.model);
      if (session.effort) args.push('--effort', session.effort);
      return args;
    },
  });
