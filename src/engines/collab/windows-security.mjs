import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WINDOWS_SID_RE = /^S-\d-\d+(?:-\d+){1,14}$/;
const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544';
const WINDOWS_NAMED_PIPE_RE = /^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/;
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

// A single long-lived Windows PowerShell worker handles DACL inspection and
// publication for directories, files, and named pipes via .NET access-control
// APIs. UTF-8 is pinned in both directions explicitly so non-ASCII paths do not
// depend on the system console code page.
const ACL_WORKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$stdin = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false), $false)',
  '$stdout = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), [System.Text.UTF8Encoding]::new($false))',
  '$stdout.AutoFlush = $true',
  'while ($null -ne ($line = $stdin.ReadLine())) {',
  '  if (-not $line.Trim()) { continue }',
  '  $request = $line | ConvertFrom-Json',
  '  $response = $null',
  '  try {',
  '    $p = [string]$request.path',
  "    $isFile = ($request.kind -eq 'file')",
  "    if ($request.op -eq 'inspect') {",
  '      $acl = if ($isFile) { [System.IO.File]::GetAccessControl($p) } else { [System.IO.Directory]::GetAccessControl($p) }',
  "    } elseif ($request.op -eq 'apply') {",
  '      $sid = [string]$request.sid',
  '      $identity = [System.Security.Principal.SecurityIdentifier]::new($sid)',
  '      $acl = if ($isFile) { [System.IO.File]::GetAccessControl($p) } else { [System.IO.Directory]::GetAccessControl($p) }',
  '      $acl.SetAccessRuleProtection($true, $false)',
  '      $explicitRules = @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))',
  '      foreach ($existing in $explicitRules) {',
  '        [void]$acl.RemoveAccessRuleAll([System.Security.AccessControl.FileSystemAccessRule]$existing)',
  '      }',
  '      $flags = if ($isFile) { [System.Security.AccessControl.InheritanceFlags]::None } else { [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit }',
  '      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity, [System.Security.AccessControl.FileSystemRights]::FullControl, $flags, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)',
  '      [void]$acl.AddAccessRule($rule)',
  '      try { $acl.SetOwner($identity) } catch { }',
  '      if ($isFile) {',
  '        [System.IO.File]::SetAccessControl($p, $acl)',
  '        $acl = [System.IO.File]::GetAccessControl($p)',
  '      } else {',
  '        [System.IO.Directory]::SetAccessControl($p, $acl)',
  '        $acl = [System.IO.Directory]::GetAccessControl($p)',
  '      }',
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

const requestWindowsAcl = (op, target, sid = null, kind = null) => {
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
        ...(kind === 'file' ? { kind } : {}),
      })}\n`);
    } catch (error) {
      clearTimeout(timer);
      aclPending.delete(id);
      resolve({ ok: false, error: error?.message || String(error) });
    }
  });
};

const normalizeRules = (rules) => {
  if (Array.isArray(rules)) return rules;
  if (rules && typeof rules === 'object') return [rules];
  return [];
};

const evaluatePrivateAcl = (parsed, principal, kind = 'directory') => {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'Windows access-control inspection returned invalid output' };
  }
  const isFile = kind === 'file';
  const label = isFile ? 'file' : 'directory';
  const rules = normalizeRules(parsed.rules);
  const owner = String(parsed.owner || '');
  if (owner !== principal.sid && owner !== WINDOWS_ADMINISTRATORS_SID) {
    return {
      ok: false,
      reason: `Windows ${label} owner ${owner || 'unknown'} is not this principal`,
    };
  }
  if (parsed.protected !== true) {
    return {
      ok: false,
      reason: `Windows ${label} ACL still inherits from its parent (DACL is not protected)`,
    };
  }
  if (rules.length === 0) {
    return { ok: false, reason: `Windows ${label} ACL has no access rules` };
  }
  for (const rule of rules) {
    const flags = Number(rule?.flags) || 0;
    if (
      String(rule?.sid || '') !== principal.sid
      || String(rule?.type || '') !== 'Allow'
      || rule?.inherited === true
      || (isFile ? (flags & 3) !== 0 : (flags & 3) !== 3)
    ) {
      return {
        ok: false,
        reason: isFile
          ? 'Windows file ACL grants access beyond this principal or has invalid inheritance'
          : 'Windows directory ACL grants access beyond this principal or lacks object/container inheritance',
      };
    }
  }
  return { ok: true };
};

const inspectWindowsPrivateAcl = async (target, kind) => {
  let principal;
  try {
    principal = await currentWindowsPrincipal();
  } catch (error) {
    return {
      ok: false,
      reason: `cannot resolve the current Windows principal: ${error?.message || String(error)}`,
    };
  }
  const response = await requestWindowsAcl('inspect', target, null, kind === 'file' ? 'file' : null);
  if (!response.ok) {
    const label = kind === 'file' ? 'file' : 'directory';
    return {
      ok: false,
      reason: `cannot read the Windows ${label} ACL: ${response.error}`,
    };
  }
  return evaluatePrivateAcl(response.acl, principal, kind);
};

const assertWindowsPrivatePathUncached = async (target, kind) => {
  const info = await lstat(target, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  const isFile = kind === 'file';
  const label = isFile ? 'file' : 'directory';
  if (!info) return { ok: false, reason: `${label} is unavailable` };
  if (info.isSymbolicLink() || (isFile ? !info.isFile() : !info.isDirectory())) {
    return { ok: false, reason: `must be a real ${label}` };
  }
  return inspectWindowsPrivateAcl(target, kind);
};

const applyWindowsPrivatePathAclUncached = async (target, kind) => {
  const existing = await lstat(target, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  const isFile = kind === 'file';
  const label = isFile ? 'file' : 'directory';
  if (existing && (existing.isSymbolicLink() || (isFile ? !existing.isFile() : !existing.isDirectory()))) {
    return { ok: false, reason: `must be a real ${label}` };
  }
  if (!existing) {
    if (isFile) return { ok: false, reason: 'file is unavailable' };
    await mkdir(target, { recursive: true, mode: 0o700 });
  }
  let principal;
  try {
    principal = await currentWindowsPrincipal();
  } catch (error) {
    return {
      ok: false,
      reason: `cannot resolve the current Windows principal: ${error?.message || String(error)}`,
    };
  }
  const response = await requestWindowsAcl('apply', target, principal.sid, isFile ? 'file' : null);
  if (!response.ok) {
    return {
      ok: false,
      reason: `cannot apply the private Windows ${label} ACL: ${response.error}`,
    };
  }
  const verdict = evaluatePrivateAcl(response.acl, principal, kind);
  if (!verdict.ok) return verdict;
  const info = await lstat(target, { bigint: true }).catch(() => null);
  if (!info || info.isSymbolicLink() || (isFile ? !info.isFile() : !info.isDirectory())) {
    return { ok: false, reason: `must be a real ${label}` };
  }
  return { ok: true };
};

const ensureWindowsPrivateDirectoryUncached = async (dir) => {
  const existing = await lstat(dir, { bigint: true }).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!existing) return applyWindowsPrivatePathAclUncached(dir, 'directory');
  return assertWindowsPrivatePathUncached(dir, 'directory');
};

// Concurrent store/coordinator operations on the same directory share one
// in-flight worker round trip; completed results are not cached because a DACL
// may be modified in place without changing the directory identity.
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
  'assert-dir',
  dir,
  () => assertWindowsPrivatePathUncached(dir, 'directory'),
);

export const ensureWindowsPrivateDirectory = (dir) => dedupeByDirectory(
  'ensure-dir',
  dir,
  () => ensureWindowsPrivateDirectoryUncached(dir),
);

export const applyWindowsPrivateDirectoryAcl = (dir) => dedupeByDirectory(
  'apply-dir',
  dir,
  () => applyWindowsPrivatePathAclUncached(dir, 'directory'),
);

export const assertWindowsPrivateFile = (file) => dedupeByDirectory(
  'assert-file',
  file,
  () => assertWindowsPrivatePathUncached(file, 'file'),
);

export const applyWindowsPrivateFileAcl = (file) => dedupeByDirectory(
  'apply-file',
  file,
  () => applyWindowsPrivatePathAclUncached(file, 'file'),
);

export const resetWindowsPrivateDirectoryCacheForTests = () => {
  pendingDirectoryOperations.clear();
};
