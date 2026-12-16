import { execFile, execFileSync } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WINDOWS_SID_RE = /^S-\d-\d+(?:-\d+){1,14}$/;
const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544';
const POWERSHELL_TIMEOUT_MS = 20_000;

let cachedWindowsPrincipal = null;

export const isNativeWindows = () => (
  process.platform === 'win32' && process.env.OS === 'Windows_NT'
);

export const windowsPowerShellPath = () => {
  const root = process.env.SystemRoot || process.env.windir || '';
  if (root && path.isAbsolute(root)) {
    return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  return 'powershell.exe';
};

const runWindowsPowerShell = async (script, extraEnv = {}, timeoutMs = POWERSHELL_TIMEOUT_MS) => {
  const { stdout } = await execFileAsync(
    windowsPowerShellPath(),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script,
    ],
    {
      env: { ...process.env, ...extraEnv },
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    },
  );
  return String(stdout || '').trim();
};

// whoami /user is the built-in, locale-independent way to resolve the current
// token SID without loading a native addon.
export const currentWindowsPrincipal = () => {
  if (cachedWindowsPrincipal) return cachedWindowsPrincipal;
  let output;
  try {
    output = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (error) {
    throw Object.assign(
      new Error(`cannot resolve the current Windows principal: ${error?.message || String(error)}`),
      { code: 'native_principal_unavailable' },
    );
  }
  const line = String(output || '').split(/\r?\n/).map((item) => item.trim()).find(Boolean) || '';
  const match = line.match(/^"?(.*?)"?,"?([^",]+)"?$/);
  if (!match || !WINDOWS_SID_RE.test(match[2])) {
    throw Object.assign(
      new Error('whoami did not report a native Windows SID for the current token'),
      { code: 'native_principal_unavailable' },
    );
  }
  cachedWindowsPrincipal = Object.freeze({
    id: `sid:${match[2]}`,
    kind: 'windows-user',
    sid: match[2],
    username: match[1].split('\\').pop() || match[1],
  });
  return cachedWindowsPrincipal;
};

const INSPECT_PRIVATE_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:RELAY_WIN_PRIVATE_PATH',
  '$acl = Get-Acl -LiteralPath $p',
  '$owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
  '$rules = @()',
  'foreach ($r in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {',
  '  $rules += [pscustomobject]@{ sid = $r.IdentityReference.Value; type = [string]$r.AccessControlType; inherited = [bool]$r.IsInherited; flags = [int]$r.InheritanceFlags; rights = [int]$r.FileSystemRights }',
  '}',
  '[pscustomobject]@{ owner = $owner; protected = [bool]$acl.AreAccessRulesProtected; rules = @($rules) } | ConvertTo-Json -Compress -Depth 4',
].join('\n');

const APPLY_PRIVATE_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$p = $env:RELAY_WIN_PRIVATE_PATH',
  '$sid = $env:RELAY_WIN_PRIVATE_SID',
  '$identity = New-Object System.Security.Principal.SecurityIdentifier($sid)',
  '$acl = Get-Acl -LiteralPath $p',
  '$acl.SetAccessRuleProtection($true, $false)',
  '$explicitRules = @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))',
  'foreach ($existing in $explicitRules) {',
  '  [void]$acl.RemoveAccessRuleAll([System.Security.AccessControl.FileSystemAccessRule]$existing)',
  '}',
  '$flags = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit',
  '$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, [System.Security.AccessControl.FileSystemRights]::FullControl, $flags, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)',
  '[void]$acl.AddAccessRule($rule)',
  'try { $acl.SetOwner($identity) } catch { }',
  'Set-Acl -LiteralPath $p -AclObject $acl',
].join('\n');

// Verification is cached per directory identity (dev+ino) so repeat checks do
// not spawn PowerShell per store operation; a replaced directory changes its
// identity and is always re-inspected.
const verifiedPrivateDirectories = new Map();

const windowsDirectoryIdentity = (info) => (
  `${info.dev.toString()}:${info.ino.toString()}:${info.birthtimeNs?.toString?.() || '0'}`
);

const normalizeRules = (rules) => {
  if (Array.isArray(rules)) return rules;
  if (rules && typeof rules === 'object') return [rules];
  return [];
};

const inspectWindowsPrivateDirectoryAcl = async (dir) => {
  const principal = currentWindowsPrincipal();
  let raw;
  try {
    raw = await runWindowsPowerShell(INSPECT_PRIVATE_ACL_SCRIPT, {
      RELAY_WIN_PRIVATE_PATH: dir,
    });
  } catch (error) {
    return {
      ok: false,
      reason: `cannot read the Windows directory ACL: ${error?.message || String(error)}`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'Windows directory ACL inspection returned invalid output' };
  }
  const rules = normalizeRules(parsed?.rules);
  const owner = String(parsed?.owner || '');
  if (owner !== principal.sid && owner !== WINDOWS_ADMINISTRATORS_SID) {
    return {
      ok: false,
      reason: `Windows directory owner ${owner || 'unknown'} is not this principal`,
    };
  }
  if (parsed?.protected !== true) {
    return {
      ok: false,
      reason: 'Windows directory ACL still inherits from its parent (DACL is not protected)',
    };
  }
  if (rules.length === 0) {
    return { ok: false, reason: 'Windows directory ACL has no access rules' };
  }
  for (const rule of rules) {
    if (
      String(rule?.sid || '') !== principal.sid
      || String(rule?.type || '') !== 'Allow'
      || rule?.inherited === true
      || ((Number(rule?.flags) || 0) & 3) !== 3
    ) {
      return {
        ok: false,
        reason: 'Windows directory ACL grants access beyond this principal or lacks object/container inheritance',
      };
    }
  }
  return { ok: true };
};

const assertWindowsPrivateDirectoryUncached = async (dir) => {
  const info = await lstat(dir, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return { ok: false, reason: 'directory is unavailable' };
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return { ok: false, reason: 'must be a real directory' };
  }
  const identity = windowsDirectoryIdentity(info);
  if (verifiedPrivateDirectories.get(dir) === identity) return { ok: true };
  const verdict = await inspectWindowsPrivateDirectoryAcl(dir);
  if (verdict.ok) verifiedPrivateDirectories.set(dir, identity);
  else verifiedPrivateDirectories.delete(dir);
  return verdict;
};

const ensureWindowsPrivateDirectoryUncached = async (dir) => {
  const existing = await lstat(dir, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!existing) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await runWindowsPowerShell(APPLY_PRIVATE_ACL_SCRIPT, {
        RELAY_WIN_PRIVATE_PATH: dir,
        RELAY_WIN_PRIVATE_SID: currentWindowsPrincipal().sid,
      });
    } catch (error) {
      return {
        ok: false,
        reason: `cannot apply the private Windows directory ACL: ${error?.message || String(error)}`,
      };
    }
  }
  return assertWindowsPrivateDirectoryUncached(dir);
};

// Concurrent store/coordinator operations on the same directory must share one
// PowerShell inspection instead of spawning one verification per caller.
const pendingDirectoryOperations = new Map();

const dedupeByDirectory = (prefix, dir, operation) => {
  const key = `${prefix}:${dir}`;
  const existing = pendingDirectoryOperations.get(key);
  if (existing) return existing;
  const pending = Promise.resolve().then(operation).finally(() => {
    pendingDirectoryOperations.delete(key);
  });
  pendingDirectoryOperations.set(key, pending);
  return pending;
};

export const assertWindowsPrivateDirectory = (dir) => dedupeByDirectory(
  'assert',
  dir,
  () => assertWindowsPrivateDirectoryUncached(dir),
);

export const ensureWindowsPrivateDirectory = (dir) => dedupeByDirectory(
  'ensure',
  dir,
  () => ensureWindowsPrivateDirectoryUncached(dir),
);

export const resetWindowsPrivateDirectoryCacheForTests = () => {
  verifiedPrivateDirectories.clear();
};
