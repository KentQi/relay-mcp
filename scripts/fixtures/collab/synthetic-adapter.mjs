import { createCliAdapter } from '../../../src/engines/collab/adapters/registry.mjs';

export const createSyntheticAdapter = (options = {}) =>
  createCliAdapter({
    adapterId: options.adapterId || 'synthetic',
    binary: options.binary || '/fixture/synthetic-harness',
    version: 'fixture-1',
    evidenceRef: 'fixture://collab/synthetic-adapter',
    supportsEffort: true,
    efforts: ['low'],
    nativeResumeAvailable: options.nativeResumeAvailable,
    requiresExecutionFence: options.requiresExecutionFence,
    terminationGraceMs: options.terminationGraceMs,
    probeVerifier: options.probeVerifier,
    runCommand: options.runCommand,
    respondPermission: options.respondPermission,
    readEvents: options.readEvents,
    cancelTurn: options.cancelTurn,
    closeSession: options.closeSession,
    env: options.env,
    cwd: options.cwd,
    profile: options.profile || {
      status: 'ready',
      verified: true,
      models: ['fixture-model'],
      catalogEvidenceRef: 'fixture://official-model-catalog',
      modelEfforts: {
        'fixture-model': ['low'],
      },
      defaultModel: 'fixture-model',
      defaultEffort: 'low',
      effectiveConfigurations: [{
        model: 'fixture-model',
        effort: 'low',
        evidenceRef: 'fixture://official-effective-configuration',
      }],
      supportsEffort: true,
      efforts: ['low'],
    },
    buildStartArgs({ prompt }) {
      return ['turn', '--json', prompt];
    },
    buildResumeArgs({ officialRef, prompt }) {
      return ['resume', officialRef, '--json', prompt];
    },
    permissionResponder: options.permissionResponder || (async ({ decision }) => ({
      ok: true,
      events: decision === 'allow'
        ? [
            { type: 'assistant.message', content: 'permission approved' },
            { type: 'result', subtype: 'success', result: 'approved continuation' },
            { type: 'turn.completed' },
          ]
        : [
            { type: 'turn.failed', reason: 'permission denied' },
          ],
    })),
  });
