// Compatibility entry for existing Kimi integrations.
import { registeredAcpAdapterAuthority } from './acp.mjs';

export {
  KIMI_ACP_ADAPTER_ID,
  KIMI_ACP_TRANSPORT,
  ACP_PROTOCOL_VERSION as KIMI_ACP_PROTOCOL_VERSION,
  KIMI_ACP_EXPECTED_VERSION,
  KIMI_ACP_DEFAULT_BINARY,
  createKimiAcpAdapter,
  createKimiAcpAdapter as createKimiAcpAdapterFactory,
} from './acp.mjs';

export const registeredKimiAcpAdapterAuthority = (adapter) => {
  const authority = registeredAcpAdapterAuthority(adapter);
  return authority?.kind === 'kimi-acp' ? authority : null;
};
