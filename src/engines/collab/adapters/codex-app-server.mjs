import { ADAPTER_OPERATIONS } from '../contract.mjs';
import {
  collabAdapterCapability,
  resolveAdapterBinary,
} from './registry.mjs';

export const CODEX_APP_SERVER_DEFAULT_BINARY = 'codex';
export const CODEX_APP_SERVER_TRANSPORT = 'app-server';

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
  const profile = options.profile || {};
  const binary = resolveAdapterBinary({
    binary: options.binary,
    envKey: 'RELAY_CODEX_BIN',
    command: CODEX_APP_SERVER_DEFAULT_BINARY,
  });
  const capabilityResult = collabAdapterCapability('codex', {
    ...profile,
    verified: false,
    transport: CODEX_APP_SERVER_TRANSPORT,
    evidenceRef: profile.evidenceRef || 'unverified:codex-app-server',
    operations: [...ADAPTER_OPERATIONS],
  }, {
    transport: CODEX_APP_SERVER_TRANSPORT,
    operations: [...ADAPTER_OPERATIONS],
  });
  if (!capabilityResult.ok) throw new Error('invalid Codex app-server capability profile');

  return Object.freeze({
    adapterId: 'codex',
    binary,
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
