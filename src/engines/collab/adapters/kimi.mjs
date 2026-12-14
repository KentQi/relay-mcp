import { ADAPTER_OPERATIONS } from '../contract.mjs';
import {
  createOfficialKimiCliAdapter,
  resolveAdapterBinary,
} from './registry.mjs';

export const KIMI_DEFAULT_BINARY = 'kimi';

export const createKimiAdapter = (options = {}) =>
  createOfficialKimiCliAdapter({
    adapterId: 'kimi-code',
    binary: resolveAdapterBinary({
      binary: options.binary,
      envKey: 'RELAY_KIMI_BIN',
      command: KIMI_DEFAULT_BINARY,
    }),
    version: '2.9.1',
    evidenceRef: 'p0:kimi:2.9.1:acp-initialize-session-new-failed',
    transport: 'stream-json',
    supportsEffort: false,
    operations: ADAPTER_OPERATIONS.filter((operation) => operation !== 'respondPermission'),
    nativeResumeAvailable: true,
    probeVerifier: options.probeVerifier,
    runCommand: options.runCommand,
    env: options.env,
    cwd: options.cwd,
    profile: {
      status: 'capability_unavailable',
      verified: false,
      authentication: 'missing_provider',
      message:
        'provider/default model is not configured; ACP initialized on 2.9.1 but session/new failed with -32000 and the stream-json transport remains unverified',
      ...(options.profile || {}),
      operations: (options.profile?.operations || ADAPTER_OPERATIONS)
        .filter((operation) => operation !== 'respondPermission'),
    },
    buildStartArgs({ session, prompt }) {
      const args = ['-p', prompt, '--output-format', 'stream-json'];
      if (session.model) args.push('--model', session.model);
      return args;
    },
    buildResumeArgs({ session, prompt, officialRef }) {
      const args = ['--session', officialRef, '-p', prompt, '--output-format', 'stream-json'];
      if (session.model) args.push('--model', session.model);
      return args;
    },
  });
