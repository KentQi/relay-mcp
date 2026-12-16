import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WINDOWS_SID_RE = /^S-\d-\d+(?:-\d+){1,14}$/;
const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544';
const ACL_REQUEST_TIMEOUT_MS = 20_000;

let cachedWindowsPrincipalPromise = null;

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

// Keep Windows PowerShell 5.1 on its own module path even when the parent
// process was launched from PowerShell 7 (whose PSModulePath is incompatible).
export const windowsPowerShellEnv = (extraEnv = {}) => {
  const root = process.env.SystemRoot || process.env.windir || '';
  const modulesPath = root && path.isAbsolute(root)
    ? path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
    : null;
  return {
    ...process.env,
    ...(modulesPath ? { PSModulePath: modulesPath } : {}),
    ...extraEnv,
  };
};

// whoami /user is the built-in, locale-independent way to resolve the current
// token SID without loading a native addon or blocking the event loop.
const resolveWindowsPrincipal = async () => {
  let output;
  try {
    const result = await execFileAsync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    output = result.stdout;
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
  return Object.freeze({
    id: `sid:${match[2]}`,
    kind: 'windows-user',
    sid: match[2],
    username: match[1].split('\\').pop() || match[1],
  });
};

export const currentWindowsPrincipal = () => {
  if (!cachedWindowsPrincipalPromise) {
    cachedWindowsPrincipalPromise = resolveWindowsPrincipal().catch((error) => {
      cachedWindowsPrincipalPromise = null;
      throw error;
    });
  }
  return cachedWindowsPrincipalPromise;
};

// A single long-lived Windows PowerShell worker handles both DACL inspection
// and publication via System.IO.Directory access-control APIs. This avoids
// Get-Acl/Set-Acl module autoload failures and per-directory process startup.
const ACL_WORKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$stdin = [Console]::In',
  '$stdout = [Console]::Out',
  'while ($null -ne ($line = $stdin.ReadLine())) {',
  '  if (-not $line.Trim()) { continue }',
  '  $request = $line | ConvertFrom-Json',
  '  $response = $null',
  '  try {',
  '    $p = [string]$request.path',
  "    if ($request.op -eq 'inspect') {",
  '      $acl = [System.IO.Directory]::GetAccessControl($p)',
  "    } elseif ($request.op -eq 'apply') {",
  '      $sid = [string]$request.sid',
  '      $identity = [System.Security.Principal.SecurityIdentifier]::new($sid)',
  '      $acl = [System.IO.Directory]::GetAccessControl($p)',
  '      $acl.SetAccessRuleProtection($true, $false)',
  '      $explicitRules = @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))',
  '      foreach ($existing in $explicitRules) {',
  '        [void]$acl.RemoveAccessRuleAll([System.Security.AccessControl.FileSystemAccessRule]$existing)',
  '      }',
  '      $flags = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit',
  '      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity, [System.Security.AccessControl.FileSystemRights]::FullControl, $flags, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)',
  '      [void]$acl.AddAccessRule($rule)',
  '      try { $acl.SetOwner($identity) } catch { }',
  '      [System.IO.Directory]::SetAccessControl($p, $acl)',
  '      $acl = [System.IO.Directory]::GetAccessControl($p)',
  '    } else { throw "unknown acl operation" }',
  '    $rules = @()',
  '    foreach ($r in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {',
  '      $rules += [pscustomobject]@{ sid = $r.IdentityReference.Value; type = [string]$r.AccessControlType; inherited = [bool]$r.IsInherited; flags = [int]$r.InheritanceFlags; rights = [int]$r.FileSystemRights }',
  '    }',
  '    $aclPayload = [pscustomobject]@{ owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; protected = [bool]$acl.AreAccessRulesProtected; rules = @($rules) }',
  '    $response = [pscustomobject]@{ id = [int]$request.id; ok = $true; acl = $aclPayload }',
  '  } catch {',
  '    $response = [pscustomobject]@{ id = [int]$request.id; ok = $false; error = [string]$_.Exception.Message }',
  '  }',
  '  $stdout.WriteLine(($response | ConvertTo-Json -Compress -Depth 6))',
  '  $stdout.Flush()',
  '}',
].join('\n');

let aclWorker = null;
let aclWorkerBuffer = '';
let aclNextRequestId = 1;
const aclPending = new Map();

const rejectAclPending = (error) => {
  for (const entry of aclPending.values()) {
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error: error?.message || String(error) });
  }
  aclPending.clear();
};

const ensureAclWorker = () => {
  if (aclWorker && !aclWorker.killed) return aclWorker;
  aclWorkerBuffer = '';
  const encoded = Buffer.from(ACL_WORKER_SCRIPT, 'utf16le').toString('base64');
  const child = spawn(
    windowsPowerShellPath(),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: windowsPowerShellEnv(),
    },
  );
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', () => {});
  child.stdout.on('data', (chunk) => {
    aclWorkerBuffer += chunk;
    let newline = aclWorkerBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = aclWorkerBuffer.slice(0, newline).trim();
      aclWorkerBuffer = aclWorkerBuffer.slice(newline + 1);
      newline = aclWorkerBuffer.indexOf('\n');
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = aclPending.get(message?.id);
      if (!entry) continue;
      aclPending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(
        message.ok === true
          ? { ok: true, acl: message.acl }
          : { ok: false, error: message.error || 'Windows ACL operation failed' },
      );
    }
  });
  child.on('error', (error) => {
    if (aclWorker === child) aclWorker = null;
    rejectAclPending(error);
  });
  child.on('exit', () => {
    if (aclWorker === child) aclWorker = null;
    rejectAclPending(new Error('Windows ACL worker exited'));
  });
  child.stdin.on('error', () => {});
  // Allow the host process to exit while the worker is idle; closing the pipes
  // on parent exit makes the PowerShell loop observe EOF and terminate.
  child.unref();
  child.stdin.unref?.();
  child.stdout.unref?.();
  child.stderr.unref?.();
  aclWorker = child;
  return child;
};

process.once('exit', () => {
  if (aclWorker) {
    try { aclWorker.kill(); } catch { /* ignore */ }
  }
});

const requestWindowsAcl = (op, target, sid = null) => {
  let child;
  try {
    child = ensureAclWorker();
  } catch (error) {
    return Promise.resolve({ ok: false, error: error?.message || String(error) });
  }
  const id = aclNextRequestId;
  aclNextRequestId += 1;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      aclPending.delete(id);
      resolve({ ok: false, error: 'Windows ACL worker request timed out' });
    }, ACL_REQUEST_TIMEOUT_MS);
    aclPending.set(id, { resolve, timer });
    try {
      child.stdin.write(`${JSON.stringify({
        id,
        op,
        path: target,
        ...(sid ? { sid } : {}),
      })}\n`);
    } catch (error) {
      clearTimeout(timer);
      aclPending.delete(id);
      resolve({ ok: false, error: error?.message || String(error) });
    }
  });
};

// Verification is cached per directory identity so repeat checks do not hit
// PowerShell; a replaced directory changes its identity and is re-inspected.
const verifiedPrivateDirectories = new Map();

const windowsDirectoryIdentity = (info) => (
  `${info.dev.toString()}:${info.ino.toString()}:${info.birthtimeNs?.toString?.() || '0'}`
);

const normalizeRules = (rules) => {
  if (Array.isArray(rules)) return rules;
  if (rules && typeof rules === 'object') return [rules];
  return [];
};

const evaluatePrivateAcl = (parsed, principal) => {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'Windows directory ACL inspection returned invalid output' };
  }
  const rules = normalizeRules(parsed.rules);
  const owner = String(parsed.owner || '');
  if (owner !== principal.sid && owner !== WINDOWS_ADMINISTRATORS_SID) {
    return {
      ok: false,
      reason: `Windows directory owner ${owner || 'unknown'} is not this principal`,
    };
  }
  if (parsed.protected !== true) {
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

const inspectWindowsPrivateDirectoryAcl = async (dir) => {
  let principal;
  try {
    principal = await currentWindowsPrincipal();
  } catch (error) {
    return {
      ok: false,
      reason: `cannot resolve the current Windows principal: ${error?.message || String(error)}`,
    };
  }
  const response = await requestWindowsAcl('inspect', dir);
  if (!response.ok) {
    return {
      ok: false,
      reason: `cannot read the Windows directory ACL: ${response.error}`,
    };
  }
  return evaluatePrivateAcl(response.acl, principal);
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

const applyWindowsPrivateDirectoryAclUncached = async (dir) => {
  const existing = await lstat(dir, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
    return { ok: false, reason: 'must be a real directory' };
  }
  if (!existing) await mkdir(dir, { recursive: true, mode: 0o700 });
  let principal;
  try {
    principal = await currentWindowsPrincipal();
  } catch (error) {
    return {
      ok: false,
      reason: `cannot resolve the current Windows principal: ${error?.message || String(error)}`,
    };
  }
  const response = await requestWindowsAcl('apply', dir, principal.sid);
  if (!response.ok) {
    verifiedPrivateDirectories.delete(dir);
    return {
      ok: false,
      reason: `cannot apply the private Windows directory ACL: ${response.error}`,
    };
  }
  const verdict = evaluatePrivateAcl(response.acl, principal);
  if (!verdict.ok) {
    verifiedPrivateDirectories.delete(dir);
    return verdict;
  }
  const info = await lstat(dir, { bigint: true }).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) {
    verifiedPrivateDirectories.delete(dir);
    return { ok: false, reason: 'must be a real directory' };
  }
  verifiedPrivateDirectories.set(dir, windowsDirectoryIdentity(info));
  return { ok: true };
};

const ensureWindowsPrivateDirectoryUncached = async (dir) => {
  const existing = await lstat(dir, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!existing) return applyWindowsPrivateDirectoryAclUncached(dir);
  return assertWindowsPrivateDirectoryUncached(dir);
};

// Concurrent store/coordinator operations on the same directory must share one
// worker round trip instead of issuing one operation per caller.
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

export const applyWindowsPrivateDirectoryAcl = (dir) => dedupeByDirectory(
  'apply',
  dir,
  () => applyWindowsPrivateDirectoryAclUncached(dir),
);

export const resetWindowsPrivateDirectoryCacheForTests = () => {
  verifiedPrivateDirectories.clear();
};
