import { spawn } from 'node:child_process';
import process from 'node:process';
import { windowsPowerShellEnv, windowsPowerShellPath } from './windows-security.mjs';

const SNAPSHOT_TIMEOUT_MS = 25_000;

const WORKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$source = @'",
  'using System;',
  'using System.Collections.Generic;',
  'using System.Diagnostics;',
  'using System.Management;',
  'using System.Runtime.InteropServices;',
  'using System.Text.RegularExpressions;',
  'public class RelayWinProcessRecord {',
  '  public int Pid { get; set; }',
  '  public string Name { get; set; }',
  '  public string Command { get; set; }',
  '  public string Executable { get; set; }',
  '  public string Cwd { get; set; }',
  '  public string Token { get; set; }',
  '}',
  'public static class RelayWinProcReader {',
  '  const uint PROCESS_QUERY_INFORMATION = 0x0400;',
  '  const uint PROCESS_VM_READ = 0x0010;',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  struct PROCESS_BASIC_INFORMATION {',
  '    public IntPtr ExitStatus;',
  '    public IntPtr PebBaseAddress;',
  '    public IntPtr AffinityMask;',
  '    public IntPtr BasePriority;',
  '    public IntPtr UniqueProcessId;',
  '    public IntPtr InheritedFromUniqueProcessId;',
  '  }',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buffer, IntPtr size, out IntPtr read);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool CloseHandle(IntPtr h);',
  '  [DllImport("ntdll.dll")]',
  '  static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PROCESS_BASIC_INFORMATION pbi, int len, out int retLen);',
  '  static IntPtr ReadPointer(IntPtr h, long addr) {',
  '    byte[] data = new byte[8];',
  '    IntPtr read;',
  '    if (!ReadProcessMemory(h, new IntPtr(addr), data, new IntPtr(8), out read)) return IntPtr.Zero;',
  '    return new IntPtr(BitConverter.ToInt64(data, 0));',
  '  }',
  '  public static string GetCwd(int pid) {',
  '    IntPtr h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);',
  '    if (h == IntPtr.Zero) return null;',
  '    try {',
  '      PROCESS_BASIC_INFORMATION pbi = new PROCESS_BASIC_INFORMATION();',
  '      int size = Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION));',
  '      int returned;',
  '      int status = NtQueryInformationProcess(h, 0, ref pbi, size, out returned);',
  '      if (status != 0 || pbi.PebBaseAddress == IntPtr.Zero) return null;',
  '      IntPtr parameters = ReadPointer(h, pbi.PebBaseAddress.ToInt64() + 0x20);',
  '      if (parameters == IntPtr.Zero) return null;',
  '      byte[] descriptor = new byte[16];',
  '      IntPtr read;',
  '      if (!ReadProcessMemory(h, new IntPtr(parameters.ToInt64() + 0x38), descriptor, new IntPtr(16), out read)) return null;',
  '      int length = BitConverter.ToUInt16(descriptor, 0);',
  '      long buffer = BitConverter.ToInt64(descriptor, 8);',
  '      if (length <= 0 || length > 65534 || buffer == 0) return null;',
  '      byte[] text = new byte[length];',
  '      if (!ReadProcessMemory(h, new IntPtr(buffer), text, new IntPtr(length), out read)) return null;',
  '      return System.Text.Encoding.Unicode.GetString(text);',
  '    } catch { return null; } finally { CloseHandle(h); }',
  '  }',
  '  public static RelayWinProcessRecord[] GetProcesses() {',
  '    List<RelayWinProcessRecord> records = new List<RelayWinProcessRecord>();',
  '    using (ManagementObjectSearcher searcher = new ManagementObjectSearcher("SELECT ProcessId, Name, CommandLine, ExecutablePath FROM Win32_Process")) {',
  '      foreach (ManagementObject item in searcher.Get()) {',
  '        RelayWinProcessRecord record = new RelayWinProcessRecord();',
  '        object pidValue = item["ProcessId"];',
  '        record.Pid = pidValue == null ? 0 : Convert.ToInt32(pidValue);',
  '        record.Name = item["Name"] as string;',
  '        record.Command = item["CommandLine"] as string;',
  '        record.Executable = item["ExecutablePath"] as string;',
  '        if (record.Pid > 0 && record.Name != null && Regex.IsMatch(record.Name, @"^node(js)?([-_.]?\\d+(\\.\\d+)*)?(\\.exe)?$", RegexOptions.IgnoreCase)) {',
  '          try { record.Cwd = GetCwd(record.Pid); } catch { }',
  '          try {',
  '            using (Process proc = Process.GetProcessById(record.Pid)) {',
  '              record.Token = "relay-process-start-v1:win32:" + proc.StartTime.ToUniversalTime().Ticks;',
  '            }',
  '          } catch { }',
  '        }',
  '        records.Add(record);',
  '      }',
  '    }',
  '    return records.ToArray();',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $source -ReferencedAssemblies @("System.dll", "System.Core.dll", "System.Management.dll")',
  '$stdin = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false), $false)',
  '$stdout = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), [System.Text.UTF8Encoding]::new($false))',
  '$stdout.AutoFlush = $true',
  'while ($null -ne ($line = $stdin.ReadLine())) {',
  '  if (-not $line.Trim()) { continue }',
  '  $request = $line | ConvertFrom-Json',
  '  $response = $null',
  '  try {',
  '    $records = [RelayWinProcReader]::GetProcesses()',
  '    $rows = New-Object System.Collections.ArrayList',
  '    foreach ($entry in $records) {',
  '      [void]$rows.Add([pscustomobject]@{ pid = [int]$entry.Pid; name = $entry.Name; command = $entry.Command; executable = $entry.Executable; cwd = $entry.Cwd; token = $entry.Token })',
  '    }',
  '    $response = [pscustomobject]@{ id = [int]$request.id; ok = $true; records = @($rows) }',
  '  } catch {',
  '    $response = [pscustomobject]@{ id = [int]$request.id; ok = $false; error = [string]$_.Exception.Message }',
  '  }',
  '  $stdout.WriteLine(($response | ConvertTo-Json -Compress -Depth 5))',
  '  $stdout.Flush()',
  '}',
].join('\n');

let worker = null;
let workerBuffer = '';
let nextRequestId = 1;
let latestSnapshot = null;
let latestSnapshotAt = 0;
const pending = new Map();

const rejectPending = (error) => {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pending.clear();
};

const ensureWorker = () => {
  if (worker && !worker.killed) return worker;
  workerBuffer = '';
  const encoded = Buffer.from(WORKER_SCRIPT, 'utf16le').toString('base64');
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
    workerBuffer += chunk;
    let newline = workerBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = workerBuffer.slice(0, newline).trim();
      workerBuffer = workerBuffer.slice(newline + 1);
      newline = workerBuffer.indexOf('\n');
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = pending.get(message?.id);
      if (!entry) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(message);
    }
  });
  child.on('error', (error) => {
    if (worker === child) worker = null;
    rejectPending(error);
  });
  child.on('exit', () => {
    if (worker === child) worker = null;
    rejectPending(new Error('Windows process inventory worker exited'));
  });
  child.stdin.on('error', () => {});
  // Let the host process exit even while the helper is idle; closing the pipes
  // on parent exit makes the worker loop observe EOF and terminate.
  child.unref();
  child.stdin.unref?.();
  child.stdout.unref?.();
  child.stderr.unref?.();
  worker = child;
  return child;
};

process.once('exit', () => {
  if (worker) {
    try { worker.kill(); } catch { /* ignore */ }
  }
});

const normalizeRecords = (records) => {
  const list = Array.isArray(records) ? records : (records ? [records] : []);
  return list
    .filter((item) => item && Number.isSafeInteger(item.pid) && item.pid > 0)
    .map((item) => ({
      pid: item.pid,
      name: typeof item.name === 'string' ? item.name : null,
      command: typeof item.command === 'string' ? item.command : null,
      executable: typeof item.executable === 'string' ? item.executable : null,
      cwd: typeof item.cwd === 'string' && item.cwd ? item.cwd : null,
      token: typeof item.token === 'string' ? item.token : null,
    }));
};

// One snapshot per request; callers that need paired list/kernel views consume
// the same returned snapshot instead of spawning a second PowerShell query.
export const readWindowsInventorySnapshot = async () => {
  let child;
  try {
    child = ensureWorker();
  } catch (error) {
    return { ok: false, error: error?.message || String(error), records: [], byPid: new Map() };
  }
  const id = nextRequestId;
  nextRequestId += 1;
  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Windows process inventory snapshot timed out'));
    }, SNAPSHOT_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    try {
      child.stdin.write(`${JSON.stringify({ id })}\n`);
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  }).catch((error) => ({ ok: false, error: error?.message || String(error) }));
  if (!response || response.ok !== true) {
    const snapshot = {
      ok: false,
      error: response?.error || 'Windows process inventory snapshot failed',
      records: [],
      byPid: new Map(),
    };
    latestSnapshot = snapshot;
    latestSnapshotAt = Date.now();
    return snapshot;
  }
  const records = normalizeRecords(response.records);
  const snapshot = {
    ok: records.length > 0,
    error: records.length > 0 ? null : 'Windows process inventory snapshot returned no processes',
    records,
    byPid: new Map(records.map((record) => [record.pid, record])),
  };
  latestSnapshot = snapshot;
  latestSnapshotAt = Date.now();
  return snapshot;
};

export const latestWindowsInventorySnapshot = () => {
  if (latestSnapshot?.ok && Date.now() - latestSnapshotAt <= 2_000) return latestSnapshot;
  return null;
};

export const ensureWindowsInventorySnapshot = async () => (
  latestWindowsInventorySnapshot() || readWindowsInventorySnapshot()
);

export const resetWindowsInventoryForTests = () => {
  latestSnapshot = null;
  latestSnapshotAt = 0;
  if (worker) {
    try { worker.kill(); } catch { /* ignore */ }
    worker = null;
  }
  rejectPending(new Error('Windows process inventory reset'));
};
