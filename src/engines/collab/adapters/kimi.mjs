import { ADAPTER_OPERATIONS } from '../contract.mjs';
import { createCliAdapter } from './registry.mjs';

export const KIMI_DEFAULT_BINARY = '/Users/kent/.kimi-code/bin/kimi';

export const createKimiAdapter = (options = {}) =>
  createCliAdapter({
    adapterId: 'kimi-code',
    binary: options.binary || KIMI_DEFAULT_BINARY,
    version: '2.9.1',
    evidenceRef: 'p0:kimi:stream-json-no-provider',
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
      message: 'provider/default model is not configured and no public effort option exists',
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
