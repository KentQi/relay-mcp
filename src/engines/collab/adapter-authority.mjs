import {
  registeredClaudePermissionHostAdapterAuthority,
} from './adapters/claude-permission-host.mjs';
import {
  registeredCodexAppServerAdapterAuthority,
} from './adapters/codex-app-server.mjs';
import {
  registeredAcpAdapterAuthority,
} from './adapters/acp.mjs';
import {
  registeredOfficialCliAdapterAuthority,
} from './adapters/registry.mjs';

export const registeredCollabAdapterAuthority = (adapter) =>
  registeredCodexAppServerAdapterAuthority(adapter)
  || registeredClaudePermissionHostAdapterAuthority(adapter)
  || registeredAcpAdapterAuthority(adapter)
  || registeredOfficialCliAdapterAuthority(adapter)
  || null;
