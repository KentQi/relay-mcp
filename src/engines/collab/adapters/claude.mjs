import { randomUUID } from 'node:crypto';
import { ADAPTER_OPERATIONS } from '../contract.mjs';
import {
  createOfficialClaudeCliAdapter,
  resolveAdapterBinary,
} from './registry.mjs';

export const CLAUDE_DEFAULT_BINARY = 'claude';
const SESSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const createClaudeAdapter = (options = {}) =>
  createOfficialClaudeCliAdapter({
    adapterId: 'claude-code',
    binary: resolveAdapterBinary({
      binary: options.binary,
      envKey: 'RELAY_CLAUDE_BIN',
      command: CLAUDE_DEFAULT_BINARY,
    }),
    version: '2.1.325',
    evidenceRef: 'p0:claude:2.1.325:stream-json-permission-host',
    transport: 'stream-json',
    supportsEffort: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    normalizeSessionId: (value) => SESSION_UUID_RE.test(String(value || '')) ? String(value) : null,
    operations: ADAPTER_OPERATIONS.filter((operation) => operation !== 'respondPermission'),
    nativeResumeAvailable: options.nativeResumeAvailable ?? true,
    terminationGraceMs: options.terminationGraceMs,
    probeVerifier: options.probeVerifier,
    runCommand: options.runCommand,
    respondPermission: options.respondPermission,
    permissionResponder: options.permissionResponder,
    readEvents: options.readEvents,
    cancelTurn: options.cancelTurn,
    closeSession: options.closeSession,
    env: options.env,
    cwd: options.cwd,
    profile: {
      status: 'capability_unavailable',
      verified: false,
      message:
        'the authenticated permission-prompt host path is a different official entry; this one-shot stream-json adapter is not yet verified',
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
