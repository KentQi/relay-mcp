import {
  registeredClaudePermissionHostAdapterAuthority,
} from './adapters/claude-permission-host.mjs';
import {
  registeredCodexAppServerAdapterAuthority,
} from './adapters/codex-app-server.mjs';
import {
  registeredKimiAcpAdapterAuthority,
} from './adapters/kimi-acp.mjs';
import {
  registeredOfficialCliAdapterAuthority,
} from './adapters/registry.mjs';

export const registeredCollabAdapterAuthority = (adapter) =>
  registeredCodexAppServerAdapterAuthority(adapter)
  || registeredClaudePermissionHostAdapterAuthority(adapter)
  || registeredKimiAcpAdapterAuthority(adapter)
  || registeredOfficialCliAdapterAuthority(adapter)
  || null;
