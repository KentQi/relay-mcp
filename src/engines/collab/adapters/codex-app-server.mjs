import {
  ADAPTER_OPERATIONS,
  normalizeAdapterCapability,
} from '../contract.mjs';

export const CODEX_APP_SERVER_DEFAULT_BINARY =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

const unavailable = (operation) => ({
  ok: false,
  status: 'unavailable',
  code: 'capability_unavailable',
  message: `codex-app-server.${operation} is not available before a verified probe`,
  result: null,
  session: null,
  turn: null,
});

export const createCodexAppServerAdapter = (options = {}) => {
  const trustedProfile = options.trustedProfile || {};
  const capabilityResult = normalizeAdapterCapability({
    adapterId: 'codex-app-server',
    version: trustedProfile.version || 'unknown',
    verified: false,
    evidenceRef: trustedProfile.evidenceRef || 'unverified:codex-app-server',
    operations: [...ADAPTER_OPERATIONS],
    models: trustedProfile.models,
    supportsEffort: true,
    efforts: trustedProfile.efforts,
  });
  if (!capabilityResult.ok) throw new Error('invalid Codex app-server capability profile');

  return Object.freeze({
    adapterId: 'codex-app-server',
    binary: options.binary || CODEX_APP_SERVER_DEFAULT_BINARY,
    getCapability: () => structuredClone(capabilityResult.capability),
    getCapabilityError: () => null,
    probe: async () => unavailable('probe'),
    openSession: async () => unavailable('openSession'),
    resumeSession: async () => unavailable('resumeSession'),
    startTurn: async () => unavailable('startTurn'),
    readEvents: async () => unavailable('readEvents'),
    respondPermission: async () => unavailable('respondPermission'),
    cancelTurn: async () => unavailable('cancelTurn'),
    closeSession: async () => unavailable('closeSession'),
  });
};

export const createCodexAppServerAdapterFactory = createCodexAppServerAdapter;
