#!/usr/bin/env node
// Local native evidence for T088. Never authorizes P8 or changes the relay ledger.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeTestEvidenceAccumulator } from './collab-gate-evidence.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(mkdtempSync(path.join(os.tmpdir(), 'relay-native-')), 'report.json');
const command = (file, ...args) => execFileSync(file, args, {
  cwd: root, encoding: 'utf8', timeout: 30_000, windowsHide: true,
}).trim();
const source = () => {
  command('git', 'diff', '--quiet', '--');
  if (command('git', 'ls-files', '--others', '--exclude-standard')) {
    throw new Error('Use a separate checkout with no untracked files');
  }
  return { head: command('git', 'rev-parse', 'HEAD'), tree: command('git', 'write-tree') };
};
const report = {
  startedAt: new Date().toISOString(), platform: process.platform, arch: process.arch,
  node: process.version, release: os.release(), status: 'blocked', suites: [],
};
const suite = async (file, required, selectedOnly = false) => {
  const entry = { file, required, passed: [], skipped: [], failed: [] };
  report.suites.push(entry);
  const accumulator = createNodeTestEvidenceAccumulator({ suitePath: file, root });
  const events = run({
    files: [path.join(root, 'scripts', file)], concurrency: false,
    ...(selectedOnly ? { testNamePatterns: required.map((name) => new RegExp('^' + name + '$')) } : {}),
  });
  for await (const event of events) accumulator.observe(event);
  const evidence = accumulator.finish();
  for (const item of evidence.cases) {
    if (item.status === 'passed') entry.passed.push(item.caseId);
    else if (item.status === 'skipped') entry.skipped.push(item.caseId);
    else {
      entry.failed.push(item.caseId);
      console.error(item.caseId, item.failureMessage);
    }
  }
  entry.missing = required.filter((name) => !entry.passed.includes(name));
  entry.duplicates = evidence.duplicates;
  entry.ok = evidence.summary?.success === true && !entry.failed.length
    && !entry.missing.length && !entry.duplicates.length && !evidence.runnerFailures.length;
  console.log(file, entry.ok ? 'passed' : 'failed', entry.passed.length, 'passed');
};

console.log('Local report', output);
try {
  if (process.argv.length !== 2) throw new Error('No arguments expected');
  if (Number(process.versions.node.split('.')[0]) !== 24) {
    throw new Error(`Run with Node.js 24 (found ${process.version})`);
  }
  const nodeDirectory = path.dirname(process.execPath);
  const bundledNpm = process.platform === 'win32'
    ? path.join(nodeDirectory, 'npm.cmd')
    : path.resolve(nodeDirectory, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!existsSync(bundledNpm)) {
    throw new Error(`Node.js 24 bundled npm was not found at ${bundledNpm}`);
  }
  report.source = source();
  report.git = command('git', '--version');
  if (process.platform === 'win32') {
    const system = path.join(process.env.SystemRoot, 'System32');
    const ps = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const inspectWindows = [
      "$ErrorActionPreference = 'Stop'",
      '$os = Get-CimInstance Win32_OperatingSystem',
      '$id = [Security.Principal.WindowsIdentity]::GetCurrent()',
      '$principal = [Security.Principal.WindowsPrincipal]::new($id)',
      '$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1',
      '$admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
      '@{caption=$os.Caption; productType=$os.ProductType; build=$os.BuildNumber; '
        + 'architecture=$cpu.Architecture; elevated=$admin} | ConvertTo-Json -Compress',
    ].join('; ');
    report.os = JSON.parse(command(ps, '-NoProfile', '-NonInteractive', '-Command', inspectWindows));
    if (report.arch !== 'x64' || report.os.architecture !== 9 || report.os.productType !== 1
      || !/Windows 11\b/i.test(report.os.caption) || report.os.elevated !== false) {
      throw new Error('Run as an ordinary user on Windows 11 x64');
    }
    process.env.RELAY_WINDOWS_FEASIBILITY_REQUIRE_NATIVE = '1';
    await suite('smoke-windows-core-feasibility.mjs', [
      'windows_native_core_claim_exit_cleanup_rescue', 'native_core_from_clean_checkout',
      'source_worktree_status_follows_the_ambient_checkout_configuration',
    ]);
    await suite('smoke-collab-coordinator.mjs', [
      'windows_private_directory_acl_recheck_and_non_ascii_worker_paths',
      'windows_named_pipe_peer_proof_rejects_malicious_server_before_credentials',
      'windows_pipe_peer_proof_rejects_wrong_tokens_and_malformed_proofs',
      'public_cancel_and_resume_route_through_the_same_scheduler_state_machine',
      'pending_cancel_restart_probes_a_persisted_effect_and_never_reissues_it',
      'windows_process_tree_identity_probe_failure_is_unconfirmable',
    ]);
    await suite('smoke-collab-adapters.mjs', [
      'windows_normal_close_observation_is_consumed_by_process_tree_completion',
    ]);
    await suite('smoke-collab-boundaries.mjs', [
      'windows_structural_paths_canonicalize_short_name_aliases_with_native_realpath',
    ]);
    await suite('smoke-collab-gate.mjs', [
      'gate_plan_binds_static_case_inventory_and_platform_policy',
      'gate_provider_tripwire_uses_argv_and_observes_every_provider',
    ], true);
  } else if (process.platform === 'linux') {
    const release = readFileSync('/etc/os-release', 'utf8');
    if (!/^ID="?ubuntu"?$/m.test(release) || !/^VERSION_ID="?24\.04"?$/m.test(release)
      || process.getuid() === 0) throw new Error('Run as an ordinary user on Ubuntu 24.04');
    report.os = 'Ubuntu 24.04';
    report.backend = command('/usr/bin/bwrap', '--version');
    process.env.RELAY_REQUIRE_LINUX_CANDIDATE = '1';
    await suite('smoke-collab-finalize.mjs', [
      'test_side_effect_is_excluded_from_candidate_and_code_commit',
      'candidate_tests_cannot_read_host_credentials',
      'candidate_tests_cannot_reach_network',
      'frozen_candidate_tests_cannot_modify_publish_roots',
      'candidate_exact_whitelisted_npm_test_uses_staged_runtime',
    ], true);
    await suite('smoke-collab-boundaries.mjs', [
      '_native_linux_proc_fd_artifact_capability_reads_and_verifies_or_fails_closed',
    ], true);
  } else throw new Error('Expected Windows 11 x64 or Ubuntu 24.04');
  report.endSource = source();
  if (report.source.head !== report.endSource.head || report.source.tree !== report.endSource.tree) {
    throw new Error('Source changed during acceptance');
  }
  report.status = report.suites.every((item) => item.ok) ? 'passed' : 'failed';
} catch (error) {
  report.reason = error.message;
  console.error(report.reason);
} finally {
  report.finishedAt = new Date().toISOString();
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  process.exitCode = report.status === 'passed' ? 0 : 1;
}
