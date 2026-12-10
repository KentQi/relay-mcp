import { ADAPTER_OPERATIONS } from '../contract.mjs';
import { createCliAdapter } from './registry.mjs';

export const CODEX_DEFAULT_BINARY =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

export const createCodexAdapter = (options = {}) =>
  createCliAdapter({
    adapterId: 'codex',
    binary: options.binary || CODEX_DEFAULT_BINARY,
    version: '0.174.0-alpha.17',
    evidenceRef: 'p0:codex:exec-json-resume',
    supportsEffort: true,
    efforts: ['low'],
    operations: ADAPTER_OPERATIONS.filter((operation) => operation !== 'respondPermission'),
    promptViaStdin: true,
    nativeResumeAvailable: true,
    probeVerifier: options.probeVerifier,
    runCommand: options.runCommand,
    env: options.env,
    cwd: options.cwd,
    profile: {
      status: 'ready',
      verified: true,
      supportsEffort: true,
      efforts: options.efforts || ['low'],
      ...(options.profile || {}),
      operations: (options.profile?.operations || ADAPTER_OPERATIONS)
        .filter((operation) => operation !== 'respondPermission'),
    },
    buildStartArgs({ session, prompt }) {
      const args = ['exec', '--json', '-C', session.cwd];
      if (session.model) args.push('-m', session.model);
      if (session.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(session.effort)}`);
      if (session.executionFence?.backend === 'sandbox-exec' && session.executionFence.verified) {
        args.push('--dangerously-bypass-approvals-and-sandbox');
      } else {
        args.push('-s', 'workspace-write');
      }
      args.push('-');
      return args;
    },
    buildResumeArgs({ session, officialRef }) {
      const args = ['exec', 'resume', officialRef];
      if (session.model) args.push('-m', session.model);
      if (session.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(session.effort)}`);
      if (session.executionFence?.backend === 'sandbox-exec' && session.executionFence.verified) {
        args.push('--dangerously-bypass-approvals-and-sandbox');
      }
      args.push('--json', '-');
      return args;
    },
  });
