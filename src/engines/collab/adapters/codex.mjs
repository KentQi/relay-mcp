import { ADAPTER_OPERATIONS } from '../contract.mjs';
import {
  createOfficialCodexCliAdapter,
  resolveAdapterBinary,
} from './registry.mjs';

export const CODEX_DEFAULT_BINARY = 'codex';

export const createCodexAdapter = (options = {}) =>
  createOfficialCodexCliAdapter({
    adapterId: 'codex',
    binary: resolveAdapterBinary({
      binary: options.binary,
      envKey: 'RELAY_CODEX_BIN',
      command: CODEX_DEFAULT_BINARY,
    }),
    version: '0.174.0-alpha.17',
    evidenceRef: 'p0:codex:exec-json-resume',
    transport: 'exec-json',
    supportsEffort: true,
    efforts: ['low'],
    operations: ADAPTER_OPERATIONS.filter((operation) => operation !== 'respondPermission'),
    promptViaStdin: true,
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
      supportsEffort: true,
      efforts: options.efforts || ['low'],
      message:
        'exec-json evidence is not verified for the current install; Codex 0.176.0-alpha.10 app-server evidence is scoped to that official transport',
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
