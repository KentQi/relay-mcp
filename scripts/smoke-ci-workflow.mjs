#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import nodeTest from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasTestContextNodeOptions } from '../src/node-options.mjs';
import { evaluateRequiredWorkflowJob } from './collab-gate-evidence.mjs';
import { expandScript } from './fixtures/npm-script-chain.mjs';

// NODE_OPTIONS 的 name/skip-pattern 会在模块加载前过滤测试。即使所有正文
// 都被过滤，Node 仍可能把文件本身记为 pass，因此必须在本文件出口对账。
const requireCompleteNodeTestRun = hasTestContextNodeOptions(process.env.NODE_OPTIONS);
const registeredNodeTests = new Set();
const executedNodeTests = new Set();
const test = (name, optionsOrFn, maybeFn) => {
  const hasOptions = typeof optionsOrFn !== 'function';
  const fn = hasOptions ? maybeFn : optionsOrFn;
  if (requireCompleteNodeTestRun) registeredNodeTests.add(name);
  const wrapped = async (t) => {
    if (requireCompleteNodeTestRun) executedNodeTests.add(name);
    return fn(t);
  };
  return hasOptions
    ? nodeTest(name, optionsOrFn, wrapped)
    : nodeTest(name, wrapped);
};
if (requireCompleteNodeTestRun) {
  process.on('exit', () => {
    const missing = [...registeredNodeTests].filter((name) => !executedNodeTests.has(name));
    if (missing.length === 0) return;
    console.error(
      `NODE_OPTIONS test filters suppressed ${missing.length} CI workflow tests; `
      + 'clear test filters instead of accepting a file-level green.',
    );
    process.exitCode = 1;
  });
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const CI_PATH = path.join(WORKFLOW_DIR, 'ci.yml');
const MAINTENANCE_PATH = path.join(WORKFLOW_DIR, 'ci-maintenance.yml');
const RUNNER_ASSERTION_PATH = path.join(WORKFLOW_DIR, 'assert-runner.mjs');
const PACKAGE_PATH = path.join(ROOT, 'package.json');

const COLLAB_GATE = 'node scripts/smoke-collab.mjs';
const CHECKOUT_ACTION = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262';
const SETUP_NODE_ACTION = 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020';
const WINDOWS_REQUIRED_ENV_ALLOWLIST = Object.freeze([
  'RELAY_COLLAB_REQUIRED_SUITE',
  'RELAY_COLLAB_REQUIRED_CASE',
]);
const VERBATIM_STRING_TAG = '!<tag:yaml.org,2002:str>';
const VERBATIM_MERGE_TAG = '!<tag:yaml.org,2002:merge>';
const LOCAL_TAGS = Object.freeze([
  '!foo.bar',
  '!foo/bar',
  '!foo@bar',
  '!foo%2Fbar',
  '!foo:bar',
  '!=foo',
]);
const ORIGINAL_TEST_COMMANDS = [
  'node scripts/smoke.mjs',
  'node scripts/smoke-patches.mjs',
  'node scripts/smoke-worktrees.mjs',
  'node scripts/smoke-lock-boundary.mjs',
  'node scripts/smoke-session-recovery.mjs',
  'node scripts/smoke-compat.mjs',
  COLLAB_GATE,
  'node scripts/smoke-content-guard.mjs',
  'node scripts/smoke-facts.mjs',
  'node scripts/smoke-brief.mjs',
  'node scripts/smoke-doctor.mjs',
  'node scripts/smoke-recall.mjs',
  'node scripts/smoke-review-regressions.mjs',
  'node scripts/smoke-perf.mjs',
  'node scripts/smoke-r12-boundary.mjs',
  'node scripts/smoke-session-perf.mjs',
  'node scripts/smoke-concurrency.mjs',
  'node scripts/smoke-archive-log.mjs',
  'node scripts/smoke-security.mjs',
  'node scripts/smoke-plugin.mjs',
  'node scripts/smoke-crash-matrix.mjs',
  'node scripts/smoke-budget.mjs',
  'node scripts/smoke-meta.mjs',
  'node scripts/smoke-structure.mjs',
  'node scripts/smoke-sync-backup.mjs',
  'node scripts/smoke-doctor-archive.mjs',
  'node scripts/smoke-rescue.mjs',
  'node scripts/smoke-rescue-zcode-db.mjs',
  'node scripts/smoke-rescue-autolaunch.mjs',
  'node scripts/smoke-autoupdate.mjs',
  'node scripts/smoke-cli-io.mjs',
  'node scripts/smoke-t021-decision.mjs',
  'node scripts/smoke-history-correction.mjs',
  'node scripts/smoke-rescue-baseline.mjs',
  'node scripts/smoke-rescue-matrix.mjs',
  'node scripts/smoke-rescue-card.mjs',
  'node scripts/smoke-rescue-profile-contract.mjs',
  'node scripts/smoke-rescue-checkpoint.mjs',
  'node scripts/smoke-rescue-idempotency.mjs',
  'node scripts/smoke-rescue-cross-harness.mjs',
  'node scripts/smoke-rescue-compat.mjs',
  'node scripts/smoke-rescue-audit-fixes.mjs',
  'node scripts/smoke-entrypoints.mjs',
];

const REQUIRED_WORKFLOW_JOBS = Object.freeze({
  'workflow-hygiene': Object.freeze([
    Object.freeze({ uses: CHECKOUT_ACTION }),
    Object.freeze({ uses: SETUP_NODE_ACTION }),
    Object.freeze({
      name: 'Check public files for local state and personal paths',
      run: 'node scripts/check-public-tree.mjs',
    }),
    Object.freeze({ name: 'Check whitespace and conflict markers' }),
  ]),
  core: Object.freeze([
    Object.freeze({ uses: CHECKOUT_ACTION }),
    Object.freeze({ uses: SETUP_NODE_ACTION }),
    Object.freeze({
      name: 'Assert actual runner platform, architecture, and Node version',
      run: 'node .github/workflows/assert-runner.mjs',
    }),
    Object.freeze({
      name: 'Relay verify',
      if: "runner.os != 'Windows'",
      run: 'node src/cli.mjs relay_verify --root .',
    }),
    Object.freeze({
      name: 'Core regression suite',
      if: "runner.os != 'Windows'",
      run: 'npm run test:core',
    }),
    Object.freeze({
      name: 'Windows native core feasibility',
      if: "runner.os == 'Windows'",
      run: 'node --test scripts/smoke-windows-core-feasibility.mjs',
    }),
    Object.freeze({
      name: 'Node preset and entrypoint regression',
      if: "runner.os == 'Windows'",
      run: 'node scripts/smoke-entrypoints.mjs',
    }),
  ]),
  'sqlite-boundary': Object.freeze([
    Object.freeze({ uses: CHECKOUT_ACTION }),
    Object.freeze({ uses: SETUP_NODE_ACTION }),
    Object.freeze({
      name: 'Exercise the expected SQLite capability',
      run: 'node scripts/smoke-rescue-zcode-db.mjs',
    }),
    Object.freeze({
      name: 'Legacy main-entry regression',
      if: "matrix.node == '22.0.0'",
      run: 'node scripts/smoke-entrypoints.mjs',
    }),
  ]),
  'collab-protocol': Object.freeze([
    Object.freeze({ uses: CHECKOUT_ACTION }),
    Object.freeze({ uses: SETUP_NODE_ACTION }),
    Object.freeze({
      name: 'Assert actual runner platform, architecture, and Node version',
      run: 'node .github/workflows/assert-runner.mjs',
    }),
    Object.freeze({
      name: 'Portable collaboration protocol contract',
      run: 'node --test scripts/smoke-collab-contract.mjs',
    }),
  ]),
  'collab-fence': Object.freeze([
    Object.freeze({ uses: CHECKOUT_ACTION }),
    Object.freeze({ uses: SETUP_NODE_ACTION }),
    Object.freeze({
      name: 'Assert actual runner platform, architecture, and Node version',
      run: 'node .github/workflows/assert-runner.mjs',
    }),
    Object.freeze({
      name: 'Check macOS fence availability',
      if: "runner.os == 'macOS'",
      run: 'test -x /usr/bin/sandbox-exec',
    }),
    Object.freeze({
      name: 'Collaboration boundary fences',
      run: 'node --test scripts/smoke-collab-boundaries.mjs',
    }),
    Object.freeze({
      name: 'Collaboration coordinator suite on Windows',
      if: "runner.os == 'Windows'",
      run: 'node scripts/collab-gate-windows-suite.mjs',
      environmentAllowlist: WINDOWS_REQUIRED_ENV_ALLOWLIST,
    }),
    Object.freeze({
      name: 'Collaboration adapter suite on Windows',
      if: "runner.os == 'Windows'",
      run: 'node --test scripts/smoke-collab-adapters.mjs',
      environmentAllowlist: WINDOWS_REQUIRED_ENV_ALLOWLIST,
    }),
    Object.freeze({
      name: 'Collaboration host entry on Windows',
      if: "runner.os == 'Windows'",
      run: 'node --test --test-name-pattern=configured_host_entry_starts_and_restarts_with_private_config_and_key scripts/smoke-collab-host.mjs',
      environmentAllowlist: WINDOWS_REQUIRED_ENV_ALLOWLIST,
    }),
    Object.freeze({
      name: 'Collaboration production runner self-tests on Windows',
      if: "runner.os == 'Windows'",
      run: 'node --test --test-name-pattern="gate_(production_runner_negative_evidence_is_mandatory|reserves_cleanup_time_before_starting_another_suite)" scripts/smoke-collab-gate.mjs',
      environmentAllowlist: WINDOWS_REQUIRED_ENV_ALLOWLIST,
    }),
    Object.freeze({
      name: 'Assert Windows process-tree policy is blocked',
      if: "runner.os == 'Windows'",
      run: 'node --test --test-name-pattern=gate_plan_binds_static_case_inventory_and_platform_policy scripts/smoke-collab-gate.mjs',
    }),
    Object.freeze({
      name: 'Windows provider tripwire',
      if: "runner.os == 'Windows'",
      run: 'node --test --test-name-pattern=gate_provider_tripwire_uses_argv_and_observes_every_provider scripts/smoke-collab-gate.mjs',
    }),
    Object.freeze({
      name: 'Full collaboration gate with native macOS fence',
      if: "runner.os == 'macOS'",
      run: 'node scripts/smoke-collab.mjs',
    }),
  ]),
  'collab-gate-self-test': Object.freeze([
    Object.freeze({ uses: CHECKOUT_ACTION }),
    Object.freeze({ uses: SETUP_NODE_ACTION }),
    Object.freeze({
      name: 'Assert actual runner platform, architecture, and Node version',
      run: 'node .github/workflows/assert-runner.mjs',
    }),
    Object.freeze({
      name: 'CI workflow contract',
      run: 'node --test scripts/smoke-ci-workflow.mjs',
    }),
    Object.freeze({
      name: 'Collaboration gate self-test',
      run: 'node --test scripts/smoke-collab-gate.mjs',
    }),
    Object.freeze({
      name: 'End-to-end acceptance startup self-test',
      run: 'node scripts/e2e-collab.mjs --self-test',
    }),
    Object.freeze({
      name: 'Full collaboration gate',
      run: 'node --test scripts/smoke-collab.mjs',
    }),
  ]),
});

const read = (file) => readFileSync(file, 'utf8');

const jobBlock = (workflow, name) => {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `missing workflow job: ${name}`);
  const next = lines.findIndex((line, index) => (
    index > start && /^  [A-Za-z0-9_-]+:$/.test(line)
  ));
  return lines.slice(start, next === -1 ? undefined : next).join('\n');
};

const workflowJobRange = (lines, name) => {
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `missing workflow job: ${name}`);
  const next = lines.findIndex((line, index) => (
    index > start && /^  [A-Za-z0-9_-]+:$/.test(line)
  ));
  return {
    start,
    end: next === -1 ? lines.length : next,
  };
};

const workflowStepRanges = (lines, jobName) => {
  const job = workflowJobRange(lines, jobName);
  const starts = [];
  for (let index = job.start + 1; index < job.end; index += 1) {
    if (/^ {6}- /.test(lines[index])) starts.push(index);
  }
  return starts.map((start, index) => ({
    start,
    end: starts[index + 1] ?? job.end,
  }));
};

const quotedYamlKey = (key, quote) => `${quote}${key}${quote}`;

const setWorkflowProperty = (
  workflow,
  {
    jobName,
    stepIndex = null,
    indent,
    key,
    value,
    quote = null,
  },
) => {
  const lines = workflow.split(/\r?\n/);
  let start;
  let end;
  if (stepIndex === null) {
    ({ start, end } = workflowJobRange(lines, jobName));
  } else {
    ({ start, end } = workflowStepRanges(lines, jobName)[stepIndex]);
  }
  const prefix = ' '.repeat(indent);
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existing = new RegExp(
    `^${prefix}(?:${escapedKey}|'${escapedKey}'|"${escapedKey}")\\s*:`,
  );
  const renderedKey = quote === null ? key : quotedYamlKey(key, quote);
  const replacement = `${prefix}${renderedKey}: ${value}`;
  const existingIndex = lines.findIndex((line, index) => (
    index >= start && index < end && existing.test(line)
  ));
  if (existingIndex === -1) lines.splice(start + 1, 0, replacement);
  else lines[existingIndex] = replacement;
  return lines.join('\n');
};

const setQuotedWorkflowProperty = (workflow, options) => (
  setWorkflowProperty(workflow, options)
);

const setNestedWorkflowProperty = (
  workflow,
  {
    jobName,
    stepIndex = null,
    headerIndent,
    headerKey,
    key,
    value,
  },
) => {
  const lines = workflow.split(/\r?\n/);
  let start;
  let end;
  if (stepIndex === null) {
    ({ start, end } = workflowJobRange(lines, jobName));
  } else {
    ({ start, end } = workflowStepRanges(lines, jobName)[stepIndex]);
  }
  const headerPrefix = ' '.repeat(headerIndent);
  const headerPattern = new RegExp(
    `^${headerPrefix}(?:${headerKey}|'${headerKey}'|"${headerKey}")\\s*:$`,
  );
  const headerIndex = lines.findIndex((line, index) => (
    index >= start && index < end && headerPattern.test(line)
  ));
  assert.notEqual(headerIndex, -1, `missing ${headerKey} under ${jobName}`);
  const childPrefix = ' '.repeat(headerIndent + 2);
  const childPattern = new RegExp(`^${childPrefix}${key}\\s*:`);
  const existingIndex = lines.findIndex((line, index) => (
    index > headerIndex && index < end && childPattern.test(line)
  ));
  const replacement = `${childPrefix}${key}: ${value}`;
  if (existingIndex === -1) lines.splice(headerIndex + 1, 0, replacement);
  else lines[existingIndex] = replacement;
  return lines.join('\n');
};

const insertWorkflowEnvironment = (workflow, key, value) => (
  workflow.replace(/^jobs:\r?$/m, `env:\n  ${key}: ${value}\njobs:`)
);

const insertStepEnvironment = (workflow, jobName, stepIndex, key, value) => {
  const lines = workflow.split(/\r?\n/);
  const range = workflowStepRanges(lines, jobName)[stepIndex];
  assert.ok(range, `missing step ${stepIndex} under ${jobName}`);
  lines.splice(range.start + 1, 0, '        env:', `          ${key}: ${value}`);
  return lines.join('\n');
};

const insertWorkflowAnchorFixtures = (workflow) => (
  workflow.replace(/^jobs:\r?$/m, [
    'x-disable-if: &disable_if',
    '  if: false',
    'x-disable-continue-on-error: &disable_continue_on_error',
    '  continue-on-error: true',
    'x-platform-probe: &platform_probe',
    '  RELAY_PLATFORM_URL: file:///tmp/injected-platform.mjs',
    'jobs:',
  ].join('\n'))
);

const setTaggedWorkflowProperty = (
  workflow,
  {
    jobName,
    stepIndex = null,
    indent,
    key,
    value = '',
    tag = VERBATIM_STRING_TAG,
  },
) => {
  const lines = workflow.split(/\r?\n/);
  let start;
  let end;
  if (stepIndex === null) {
    ({ start, end } = workflowJobRange(lines, jobName));
  } else {
    ({ start, end } = workflowStepRanges(lines, jobName)[stepIndex]);
  }
  const prefix = ' '.repeat(indent);
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existing = new RegExp(
    `^${prefix}(?:${escapedKey}|'${escapedKey}'|"${escapedKey}")\\s*:`,
  );
  const replacement = `${prefix}${tag} ${key}:${value}`;
  const existingIndex = lines.findIndex((line, index) => (
    index >= start && index < end && existing.test(line)
  ));
  if (existingIndex === -1) lines.splice(start + 1, 0, replacement);
  else lines[existingIndex] = replacement;
  return lines.join('\n');
};

const insertTaggedWorkflowEnvironment = (
  workflow,
  key,
  value,
  tag = VERBATIM_STRING_TAG,
) => (
  workflow.replace(
    /^jobs:\r?$/m,
    `${tag} env:\n  ${key}: ${value}\njobs:`,
  )
);

const evaluateWorkflowJob = (workflow, jobName) => (
  evaluateRequiredWorkflowJob(workflow, {
    jobName,
    requiredSteps: REQUIRED_WORKFLOW_JOBS[jobName],
  })
);

const hasLinuxFullGateStep = (gate) => evaluateRequiredWorkflowJob(gate, {
  jobName: 'collab-gate-self-test',
  requiredRun: 'node --test scripts/smoke-collab.mjs',
}).ok;

const findYamlParser = () => {
  const python = spawnSync(
    'python3',
    ['-c', 'import yaml; print(yaml.__version__)'],
    { encoding: 'utf8' },
  );
  if (python.status === 0) {
    return {
      command: 'python3',
      args: [
        '-c',
        [
          'import sys, yaml',
          'for filename in sys.argv[1:]:',
          '    with open(filename, encoding="utf-8") as stream:',
          '        yaml.safe_load(stream)',
        ].join('\n'),
      ],
    };
  }

  const ruby = spawnSync(
    'ruby',
    ['-e', 'require "yaml"; puts Psych::VERSION'],
    { encoding: 'utf8' },
  );
  if (ruby.status === 0) {
    return {
      command: 'ruby',
      args: [
        '-e',
        [
          'require "yaml"',
          'def reject_explicit_tags(node)',
          '  abort("explicit YAML tags are unsupported") if node.respond_to?(:tag) && node.tag',
          '  node.children.each { |child| reject_explicit_tags(child) } if node.respond_to?(:children) && node.children',
          'end',
          'ARGV.each do |filename|',
          '  documents = YAML.parse_stream(File.read(filename))',
          '  abort("expected exactly one YAML document: #{filename}") unless documents.children.length == 1',
          '  document = documents.children.first',
          '  abort("explicit YAML document markers are unsupported: #{filename}") unless document.implicit && document.implicit_end',
          '  reject_explicit_tags(document)',
          'end',
        ].join('\n'),
      ],
    };
  }
  return null;
};

test('npm test composes test:core and runs workflow checks before the complete collaboration suite', () => {
  const packageJson = JSON.parse(read(PACKAGE_PATH));
  const coreCommands = expandScript(packageJson.scripts, 'test:core');
  const testCommands = expandScript(packageJson.scripts, 'test');
  const expectedCore = [
    ...ORIGINAL_TEST_COMMANDS.slice(0, 6),
    ...ORIGINAL_TEST_COMMANDS.slice(7),
  ];

  assert.deepEqual(coreCommands, expectedCore);
  assert.deepEqual(testCommands, [
    ...expectedCore,
    'node --test scripts/smoke-ci-workflow.mjs',
    COLLAB_GATE,
  ]);
  assert.equal(testCommands.length, 44);
  assert.equal(new Set(testCommands).size, 44);
  assert.match(packageJson.scripts.test, /^npm run test:core && npm run test:collab$/);
});

test('only trusted main pushes can override the Linux x64 core runner', () => {
  const ci = read(CI_PATH);
  const core = jobBlock(ci, 'core');

  assert.match(
    ci,
    /^on:\r?\n  push:\r?\n    branches:\r?\n      - main\r?\n  pull_request:\r?\n  merge_group:/m,
  );
  assert.doesNotMatch(ci, /^  push:\r?\n  pull_request:/m);
  const runner = "runs-on: ${{ github.event_name == 'push' && github.repository == 'KentQi/relay-mcp' && github.ref == 'refs/heads/main' && matrix.platform == 'linux' && matrix.arch == 'x64' && vars.CI_RUNNER || matrix.runner }}";
  assert.deepEqual(core.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('runs-on:')), [runner]);
  assert.doesNotMatch(ci.replace(runner, ''), /CI_RUNNER/);
  for (const job of ['workflow-hygiene', 'core', 'collab-protocol', 'collab-fence']) {
    assert.doesNotMatch(jobBlock(ci, job), /^ +continue-on-error:/m);
  }
  assert.doesNotMatch(ci, /^    paths:/m);

  assert.match(core, /name: relay-core-\$\{\{ matrix\.os \}\}-\$\{\{ matrix\.arch \}\}-node\$\{\{ matrix\.node \}\}/);
  assert.match(core, /fail-fast: false/);
  assert.match(core, /- \{os: linux, platform: linux, arch: x64, node: 22, runner: ubuntu-24\.04\}/);
  assert.match(core, /- \{os: linux, platform: linux, arch: x64, node: 24, runner: ubuntu-24\.04\}/);
  assert.match(core, /- \{os: linux, platform: linux, arch: x64, node: 26, runner: ubuntu-24\.04\}/);
  assert.match(core, /- \{os: macos, platform: darwin, arch: arm64, node: 24, runner: macos-15\}/);
  assert.match(core, /- \{os: windows, platform: win32, arch: x64, node: 24, runner: windows-2025\}/);
  assert.match(core, /node \.github\/workflows\/assert-runner\.mjs/);
  assert.match(core, /EXPECTED_PLATFORM: \$\{\{ matrix\.platform \}\}/);
  assert.match(core, /EXPECTED_ARCH: \$\{\{ matrix\.arch \}\}/);
  assert.match(core, /EXPECTED_NODE_MAJOR: \$\{\{ matrix\.node \}\}/);
  assert.match(core, /- name: Relay verify\n        if: runner\.os != 'Windows'\n        run: node src\/cli\.mjs relay_verify --root \./);
  assert.match(core, /if: runner\.os != 'Windows'/);
  assert.match(core, /run: npm run test:core/);
  assert.match(core, /if: runner\.os == 'Windows'/);
  assert.match(core, /run: node --test scripts\/smoke-windows-core-feasibility\.mjs/);
  assert.match(core, /shell: pwsh\s+env:\s+RELAY_WINDOWS_FEASIBILITY_REQUIRE_NATIVE: '1'/);
  assert.ok(existsSync(path.join(ROOT, 'scripts', 'smoke-windows-core-feasibility.mjs')));
});

test('ci_matrix_failures_are_visible_and_sqlite_capabilities_are_exercised_separately', () => {
  const ci = read(CI_PATH);
  assert.doesNotMatch(ci, /tier:|^ +continue-on-error:/m);
  const sqlite = jobBlock(ci, 'sqlite-boundary');
  assert.match(sqlite, /node: '22\.0\.0', sqlite: unavailable/);
  assert.match(sqlite, /node: '22\.13\.0', sqlite: required/);
  assert.match(sqlite, /node-version: \$\{\{ matrix\.node \}\}/);
  assert.match(sqlite, /RELAY_TEST_SQLITE: \$\{\{ matrix\.sqlite \}\}/);
  assert.match(sqlite, /run: node scripts\/smoke-rescue-zcode-db\.mjs/);
});

test('workflow actions are pinned and each checkout uses full history without credentials', () => {
  for (const [file, count] of [[CI_PATH, 6], [MAINTENANCE_PATH, 1]]) {
    const workflow = read(file);
    const steps = [...workflow.matchAll(/^ {6}- uses: ([^\s]+)[^\r\n]*((?:\r?\n {8,}[^\r\n]+)*)/gm)];
    assert.equal(steps.length, count * 2);
    for (const [, action, options] of steps) {
      assert.match(action, /^actions\/(checkout|setup-node)@[a-f0-9]{40}$/);
      if (!action.startsWith('actions/checkout@')) continue;
      assert.match(options, /^ {10}fetch-depth: 0\r?$/m);
      assert.match(options, /^ {10}persist-credentials: false\r?$/m);
    }
  }
});

test('CI exposes independent gate, protocol, and fence checks', () => {
  const ci = read(CI_PATH);
  const gate = jobBlock(ci, 'collab-gate-self-test');
  const protocol = jobBlock(ci, 'collab-protocol');
  const fence = jobBlock(ci, 'collab-fence');

  assert.match(gate, /name: relay-collab-gate-self-test/);
  assert.match(gate, /run: node --test scripts\/smoke-ci-workflow\.mjs/);
  assert.match(gate, /run: node --test scripts\/smoke-collab-gate\.mjs/);
  assert.match(gate, /run: node scripts\/e2e-collab\.mjs --self-test/);
  assert.ok(hasLinuxFullGateStep(gate), 'full Linux gate must execute unconditionally');

  assert.match(protocol, /name: relay-collab-protocol-\$\{\{ matrix\.os \}\}-\$\{\{ matrix\.arch \}\}-node\$\{\{ matrix\.node \}\}/);
  assert.match(fence, /name: relay-fence-\$\{\{ matrix\.os \}\}-\$\{\{ matrix\.arch \}\}-node24/);
  assert.doesNotMatch(ci, /relay-collab-fence/);
  for (const job of [protocol, fence]) {
    assert.match(job, /- \{os: linux, platform: linux, arch: x64, node: 24, runner: ubuntu-24\.04\}/);
    assert.match(job, /- \{os: macos, platform: darwin, arch: arm64, node: 24, runner: macos-15\}/);
    assert.match(job, /- \{os: windows, platform: win32, arch: x64, node: 24, runner: windows-2025\}/);
    assert.match(job, /runs-on: \$\{\{ matrix\.runner \}\}/);
  }
  assert.match(protocol, /run: node --test scripts\/smoke-collab-contract\.mjs/);
  assert.match(
    fence,
    /^ {6}- name: Check macOS fence availability\r?\n {8}if: runner\.os == 'macOS'\r?\n {8}run: test -x \/usr\/bin\/sandbox-exec$/m,
  );
  assert.match(fence, /run: node --test scripts\/smoke-collab-boundaries\.mjs/);
  assert.match(
    fence,
    /^ {6}- name: Windows provider tripwire\r?\n {8}if: runner\.os == 'Windows'\r?\n {8}run: node --test --test-name-pattern=gate_provider_tripwire_uses_argv_and_observes_every_provider scripts\/smoke-collab-gate\.mjs$/m,
  );
  assert.match(
    fence,
    /- name: Full collaboration gate with native macOS fence\n        if: runner\.os == 'macOS'\n        env:\n          RELAY_COLLAB_GATE_TIMEOUT_MS: '900000'\n          RELAY_COLLAB_SUITE_TIMEOUT_MS: '600000'\n        run: node scripts\/smoke-collab\.mjs/,
  );
});

test('CI contract enumerates every required job and workflow step', () => {
  const workflow = read(CI_PATH);

  for (const jobName of Object.keys(REQUIRED_WORKFLOW_JOBS)) {
    const result = evaluateWorkflowJob(workflow, jobName);
    assert.equal(result.ok, true, `${jobName}: ${result.message}`);
  }
});

test('CI contract rejects quoted job and step disablement for every required entry', () => {
  const workflow = read(CI_PATH);
  const quotes = ["'", '"'];

  for (const [jobIndex, jobName] of Object.keys(REQUIRED_WORKFLOW_JOBS).entries()) {
    const quote = quotes[jobIndex % quotes.length];
    const disabledJob = setQuotedWorkflowProperty(workflow, {
      jobName,
      indent: 4,
      key: 'if',
      value: 'false',
      quote,
    });
    const jobResult = evaluateWorkflowJob(disabledJob, jobName);
    assert.equal(jobResult.ok, false, `${jobName} accepted a quoted job if`);

    const optionalJob = setQuotedWorkflowProperty(workflow, {
      jobName,
      indent: 4,
      key: 'continue-on-error',
      value: 'true',
      quote,
    });
    const optionalJobResult = evaluateWorkflowJob(optionalJob, jobName);
    assert.equal(
      optionalJobResult.ok,
      false,
      `${jobName} accepted quoted job continue-on-error`,
    );

    const steps = REQUIRED_WORKFLOW_JOBS[jobName];
    for (const [stepIndex] of steps.entries()) {
      const stepQuote = quotes[(jobIndex + stepIndex) % quotes.length];
      const disabledStep = setQuotedWorkflowProperty(workflow, {
        jobName,
        stepIndex,
        indent: 8,
        key: 'if',
        value: 'false',
        quote: stepQuote,
      });
      const stepResult = evaluateWorkflowJob(disabledStep, jobName);
      assert.equal(
        stepResult.ok,
        false,
        `${jobName} step ${stepIndex} accepted a quoted if`,
      );

      const optionalStep = setQuotedWorkflowProperty(workflow, {
        jobName,
        stepIndex,
        indent: 8,
        key: 'continue-on-error',
        value: 'true',
        quote: stepQuote,
      });
      const optionalStepResult = evaluateWorkflowJob(optionalStep, jobName);
      assert.equal(
        optionalStepResult.ok,
        false,
        `${jobName} step ${stepIndex} accepted quoted continue-on-error`,
      );
    }
  }
});

test('CI contract treats quoted and unquoted workflow control keys equally', () => {
  const workflow = read(CI_PATH);
  const quotedKeys = workflow.split(/\r?\n/).map((line, lineIndex) => {
    const match = /^( {4}| {8})(if|continue-on-error)(\s*:.*)$/.exec(line);
    if (!match) return line;
    const quote = lineIndex % 2 === 0 ? "'" : '"';
    return `${match[1]}${quotedYamlKey(match[2], quote)}${match[3]}`;
  }).join('\n');

  for (const jobName of Object.keys(REQUIRED_WORKFLOW_JOBS)) {
    const result = evaluateWorkflowJob(quotedKeys, jobName);
    assert.equal(result.ok, true, `${jobName}: ${result.message}`);
  }
});

test('CI contract rejects YAML merge aliases for every required job and step', () => {
  const workflow = insertWorkflowAnchorFixtures(read(CI_PATH));
  for (const [jobName, steps] of Object.entries(REQUIRED_WORKFLOW_JOBS)) {
    for (const [key, anchor] of [
      ['if', 'disable_if'],
      ['continue-on-error', 'disable_continue_on_error'],
    ]) {
      const mergedJob = setWorkflowProperty(workflow, {
        jobName,
        indent: 4,
        key: '<<',
        value: `*${anchor}`,
      });
      const jobResult = evaluateWorkflowJob(mergedJob, jobName);
      assert.equal(
        jobResult.ok,
        false,
        `${jobName} accepted merge alias ${key}`,
      );

      for (const [stepIndex] of steps.entries()) {
        const mergedStep = setWorkflowProperty(workflow, {
          jobName,
          stepIndex,
          indent: 8,
          key: '<<',
          value: `*${anchor}`,
        });
        const stepResult = evaluateWorkflowJob(mergedStep, jobName);
        assert.equal(
          stepResult.ok,
          false,
          `${jobName} step ${stepIndex} accepted merge alias ${key}`,
        );
      }
    }
  }
});

test('CI contract rejects verbatim tags on required job and step controls', () => {
  const workflow = read(CI_PATH);
  for (const [jobName, steps] of Object.entries(REQUIRED_WORKFLOW_JOBS)) {
    for (const [key, value] of [
      ['if', 'false'],
      ['continue-on-error', 'true'],
    ]) {
      const taggedJob = setTaggedWorkflowProperty(workflow, {
        jobName,
        indent: 4,
        key,
        value: ` ${value}`,
      });
      assert.equal(
        evaluateWorkflowJob(taggedJob, jobName).ok,
        false,
        `${jobName} accepted verbatim-tagged job ${key}`,
      );

      for (const [stepIndex] of steps.entries()) {
        const taggedStep = setTaggedWorkflowProperty(workflow, {
          jobName,
          stepIndex,
          indent: 8,
          key,
          value: ` ${value}`,
        });
        assert.equal(
          evaluateWorkflowJob(taggedStep, jobName).ok,
          false,
          `${jobName} step ${stepIndex} accepted verbatim-tagged ${key}`,
        );
      }
    }
  }
});

test('CI contract rejects bare and shorthand YAML tag tokens', () => {
  const workflow = read(CI_PATH);
  for (const tag of ['!', '!custom', '!!str']) {
    const tagged = setTaggedWorkflowProperty(workflow, {
      jobName: 'collab-fence',
      indent: 4,
      key: 'if',
      value: ' false',
      tag,
    });
    assert.equal(
      evaluateWorkflowJob(tagged, 'collab-fence').ok,
      false,
      `accepted YAML tag token ${tag}`,
    );
  }
});

test('CI contract rejects local tags on every required job and step control', () => {
  const workflow = read(CI_PATH);
  for (const tag of LOCAL_TAGS) {
    for (const [jobName, steps] of Object.entries(REQUIRED_WORKFLOW_JOBS)) {
      for (const [key, value] of [
        ['if', 'false'],
        ['continue-on-error', 'true'],
      ]) {
        const taggedJob = setTaggedWorkflowProperty(workflow, {
          jobName,
          indent: 4,
          key,
          value: ` ${value}`,
          tag,
        });
        assert.equal(
          evaluateWorkflowJob(taggedJob, jobName).ok,
          false,
          `${jobName} accepted local tag ${tag} on job ${key}`,
        );

        for (const [stepIndex] of steps.entries()) {
          const taggedStep = setTaggedWorkflowProperty(workflow, {
            jobName,
            stepIndex,
            indent: 8,
            key,
            value: ` ${value}`,
            tag,
          });
          assert.equal(
            evaluateWorkflowJob(taggedStep, jobName).ok,
            false,
            `${jobName} step ${stepIndex} accepted local tag ${tag} on ${key}`,
          );
        }
      }
    }
  }
});

test('CI contract rejects verbatim tags on workflow, job, and step env', () => {
  const workflow = read(CI_PATH);
  const jobName = 'collab-fence';
  const adapterStep = REQUIRED_WORKFLOW_JOBS[jobName]
    .findIndex((step) => step.name === 'Collaboration adapter suite on Windows');
  assert.notEqual(adapterStep, -1);

  const cases = [
    ['workflow env', insertTaggedWorkflowEnvironment(
      workflow,
      'RELAY_PLATFORM_URL',
      'file:///tmp/injected-platform.mjs',
    )],
    ['job env', setTaggedWorkflowProperty(workflow, {
      jobName,
      indent: 4,
      key: 'env',
    })],
    ['step env', setTaggedWorkflowProperty(workflow, {
      jobName,
      stepIndex: adapterStep,
      indent: 8,
      key: 'env',
      value: '\n          RELAY_PLATFORM_URL: file:///tmp/injected-platform.mjs',
    })],
  ];
  for (const [label, taggedWorkflow] of cases) {
    assert.equal(
      evaluateWorkflowJob(taggedWorkflow, jobName).ok,
      false,
      `accepted verbatim-tagged ${label}`,
    );
  }
});

test('CI contract rejects local tags on workflow, job, and step env', () => {
  const workflow = read(CI_PATH);
  const jobName = 'collab-fence';
  const adapterStep = REQUIRED_WORKFLOW_JOBS[jobName]
    .findIndex((step) => step.name === 'Collaboration adapter suite on Windows');
  assert.notEqual(adapterStep, -1);

  for (const tag of LOCAL_TAGS) {
    const cases = [
      ['workflow env', insertTaggedWorkflowEnvironment(
        workflow,
        'RELAY_PLATFORM_URL',
        'file:///tmp/injected-platform.mjs',
        tag,
      )],
      ['job env', setTaggedWorkflowProperty(workflow, {
        jobName,
        indent: 4,
        key: 'env',
        tag,
      })],
      ['step env', setTaggedWorkflowProperty(workflow, {
        jobName,
        stepIndex: adapterStep,
        indent: 8,
        key: 'env',
        value: '\n          RELAY_PLATFORM_URL: file:///tmp/injected-platform.mjs',
        tag,
      })],
    ];
    for (const [label, taggedWorkflow] of cases) {
      assert.equal(
        evaluateWorkflowJob(taggedWorkflow, jobName).ok,
        false,
        `accepted local tag ${tag} on ${label}`,
      );
    }
  }
});

test('CI contract preserves quoted and commented tag-like text', () => {
  const workflow = read(CI_PATH);
  const quoted = workflow.replace(
    /^jobs:\r?$/m,
    [
      'x-quoted-tag: "!foo/bar"',
      "x-single-quoted-tag: '!foo@bar'",
      '# !foo.bar must remain a comment',
      'jobs:',
    ].join('\n'),
  );
  const result = evaluateWorkflowJob(quoted, 'collab-fence');
  assert.equal(result.ok, true, result.message);
});

test('CI contract preserves scalar not-equal expressions', () => {
  const workflow = read(CI_PATH);
  assert.match(workflow, /if: runner\.os != 'Windows'/);
  for (const jobName of ['core', 'collab-fence']) {
    const result = evaluateWorkflowJob(workflow, jobName);
    assert.equal(result.ok, true, `${jobName}: ${result.message}`);
  }
});

test('CI contract rejects verbatim-tagged merge keys on jobs and steps', () => {
  const workflow = read(CI_PATH);
  const jobName = 'collab-fence';
  const adapterStep = REQUIRED_WORKFLOW_JOBS[jobName]
    .findIndex((step) => step.name === 'Collaboration adapter suite on Windows');
  assert.notEqual(adapterStep, -1);

  const taggedJobMerge = setTaggedWorkflowProperty(workflow, {
    jobName,
    indent: 4,
    tag: VERBATIM_MERGE_TAG,
    key: "'<<'",
    value: ' {if: false}',
  });
  assert.equal(
    evaluateWorkflowJob(taggedJobMerge, jobName).ok,
    false,
    'accepted verbatim-tagged job merge key',
  );

  const taggedStepMerge = setTaggedWorkflowProperty(workflow, {
    jobName,
    stepIndex: adapterStep,
    indent: 8,
    tag: VERBATIM_MERGE_TAG,
    key: "'<<'",
    value: ' {continue-on-error: true}',
  });
  assert.equal(
    evaluateWorkflowJob(taggedStepMerge, jobName).ok,
    false,
    'accepted verbatim-tagged step merge key',
  );
});

test('CI contract rejects trailing YAML documents', () => {
  const workflow = `${read(CI_PATH)}
---
name: injected-second-document
jobs: {}
`;
  for (const jobName of Object.keys(REQUIRED_WORKFLOW_JOBS)) {
    const result = evaluateWorkflowJob(workflow, jobName);
    assert.equal(result.ok, false, `${jobName} accepted a second YAML document`);
  }
});

test('CI contract rejects consecutive empty or repeated document starts', () => {
  const workflow = read(CI_PATH);
  const emptyFirstDocument = `---
# first document intentionally empty
---
${workflow}`;
  const repeatedStarts = `---
---
${workflow}`;
  for (const [label, candidate] of [
    ['empty first document', emptyFirstDocument],
    ['repeated document starts', repeatedStarts],
  ]) {
    for (const jobName of Object.keys(REQUIRED_WORKFLOW_JOBS)) {
      assert.equal(
        evaluateWorkflowJob(candidate, jobName).ok,
        false,
        `${jobName} accepted ${label}`,
      );
    }
  }
});

test('Windows collaboration suites run without platform or token probes', () => {
  const workflow = read(CI_PATH);
  const jobName = 'collab-fence';
  const clean = evaluateWorkflowJob(workflow, jobName);
  assert.equal(clean.ok, true, clean.message);

  for (const [key, value] of [
    ['RELAY_PLATFORM_URL', 'file:///tmp/injected-platform.mjs'],
    ['RELAY_TEST_TOKEN', 'fixture-only'],
  ]) {
    const workflowInjection = insertWorkflowEnvironment(workflow, key, value);
    const workflowResult = evaluateWorkflowJob(workflowInjection, jobName);
    assert.equal(workflowResult.ok, false, `accepted workflow env ${key}`);

    const jobInjection = setNestedWorkflowProperty(workflow, {
      jobName,
      headerIndent: 4,
      headerKey: 'env',
      key,
      value,
    });
    const jobResult = evaluateWorkflowJob(jobInjection, jobName);
    assert.equal(jobResult.ok, false, `accepted job env ${key}`);
  }

  const windowsStepNames = [
    'Collaboration coordinator suite on Windows',
    'Collaboration adapter suite on Windows',
    'Collaboration host entry on Windows',
    'Collaboration production runner self-tests on Windows',
  ];
  for (const name of windowsStepNames) {
    const stepIndex = REQUIRED_WORKFLOW_JOBS[jobName]
      .findIndex((step) => step.name === name);
    assert.notEqual(stepIndex, -1);
    for (const [key, value] of [
      ['RELAY_PLATFORM_URL', 'file:///tmp/injected-platform.mjs'],
      ['RELAY_TEST_TOKEN', 'fixture-only'],
    ]) {
      const stepInjection = insertStepEnvironment(
        workflow,
        jobName,
        stepIndex,
        key,
        value,
      );
      const stepResult = evaluateWorkflowJob(stepInjection, jobName);
      assert.equal(stepResult.ok, false, `${name} accepted inherited probe env ${key}`);
    }
  }

  const anchored = insertWorkflowAnchorFixtures(workflow);
  const workflowMerge = anchored.replace(
    /^jobs:\r?$/m,
    'env:\n  <<: *platform_probe\njobs:',
  );
  assert.equal(
    evaluateWorkflowJob(workflowMerge, jobName).ok,
    false,
    'accepted workflow env merge alias',
  );
  const jobMerge = setNestedWorkflowProperty(anchored, {
    jobName,
    headerIndent: 4,
    headerKey: 'env',
    key: '<<',
    value: '*platform_probe',
  });
  assert.equal(
    evaluateWorkflowJob(jobMerge, jobName).ok,
    false,
    'accepted job env merge alias',
  );
  for (const name of windowsStepNames) {
    const stepIndex = REQUIRED_WORKFLOW_JOBS[jobName]
      .findIndex((step) => step.name === name);
    const stepMerge = setWorkflowProperty(anchored, {
      jobName,
      stepIndex,
      indent: 8,
      key: '<<',
      value: '*platform_probe',
    });
    assert.equal(
      evaluateWorkflowJob(stepMerge, jobName).ok,
      false,
      `${name} accepted env merge alias`,
    );
  }
});

test('Linux full gate check rejects commented and disabled workflow steps', () => {
  const gate = jobBlock(read(CI_PATH), 'collab-gate-self-test');
  const command = '        run: node --test scripts/smoke-collab.mjs';
  const commented = gate.replace(command, '        # ' + command.trimStart());
  const disabled = gate.replace(command, '        if: false\n' + command);
  assert.equal(hasLinuxFullGateStep(gate), true);
  assert.equal(hasLinuxFullGateStep(commented), false);
  assert.equal(hasLinuxFullGateStep(disabled), false);
  assert.equal(hasLinuxFullGateStep(gate.replace(command,
    '        continue-on-error: true\n' + command)), false);
  assert.equal(hasLinuxFullGateStep(gate.replace('    steps:',
    '    continue-on-error: true\n    steps:')), false);
  assert.equal(hasLinuxFullGateStep(gate.replace(command,
    '        continue-on-error: false\n' + command)), true);
});

test('manual CI_RUNNER maintenance is restricted to this repository and main', () => {
  const maintenance = read(MAINTENANCE_PATH);

  assert.match(maintenance, /^on:\r?\n  workflow_dispatch:/m);
  assert.doesNotMatch(maintenance, /^  (push|pull_request|merge_group):/m);
  assert.match(maintenance, /github\.repository == 'KentQi\/relay-mcp'/);
  assert.match(maintenance, /github\.ref == 'refs\/heads\/main'/);
  assert.match(maintenance, /name: relay-maintenance-core-linux-x64-node24/);
  assert.match(maintenance, /runs-on: \$\{\{ vars\.CI_RUNNER \|\| 'ubuntu-24\.04' \}\}/);
  assert.match(maintenance, /persist-credentials: false/);
  assert.match(maintenance, /node \.github\/workflows\/assert-runner\.mjs/);
  assert.match(maintenance, /run: npm run test:core/);
  assert.doesNotMatch(maintenance, /continue-on-error/);
});

test('runner assertion checks the live platform, architecture, and Node major', () => {
  assert.ok(existsSync(RUNNER_ASSERTION_PATH), 'missing workflow runner assertion');
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  const run = (overrides = {}) => spawnSync(process.execPath, [RUNNER_ASSERTION_PATH], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...cleanEnv,
      EXPECTED_PLATFORM: process.platform,
      EXPECTED_ARCH: process.arch,
      EXPECTED_NODE_MAJOR: process.versions.node.split('.')[0],
      ...overrides,
    },
  });

  const match = run();
  assert.equal(match.status, 0, `${match.stdout}\n${match.stderr}`);

  const mismatch = run({
    EXPECTED_PLATFORM: process.platform === 'win32' ? 'linux' : 'win32',
  });
  assert.notEqual(mismatch.status, 0);
  assert.match(`${mismatch.stdout}\n${mismatch.stderr}`, /platform/i);

  const nestedRun = run({ NODE_TEST_CONTEXT: '' });
  assert.notEqual(nestedRun.status, 0, 'an empty NODE_TEST_CONTEXT can cause a zero-case test run');
  assert.match(nestedRun.stderr, /NODE_TEST_CONTEXT/);
});

test('CI does not set the internal Node test context', () => {
  for (const file of [CI_PATH, MAINTENANCE_PATH]) {
    assert.doesNotMatch(read(file), /^\s*NODE_TEST_CONTEXT\s*:/m, file);
  }
});

test('workflow YAML parses with an independent YAML parser', (t) => {
  const parser = findYamlParser();
  if (!parser && process.env.GITHUB_ACTIONS !== 'true') {
    t.skip('independent YAML validation requires PyYAML or Psych and is mandatory in CI');
    return;
  }
  assert.ok(parser, 'requires python3 with PyYAML or Ruby with Psych for the YAML check');
  const result = spawnSync(
    parser.command,
    [...parser.args, CI_PATH, MAINTENANCE_PATH],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test('Ruby YAML fallback enforces one marker-free untagged document', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Ruby fallback probe requires a POSIX shell');
    return;
  }
  const ruby = spawnSync(
    'ruby',
    ['-e', 'require "yaml"; puts Psych::VERSION'],
    { encoding: 'utf8' },
  );
  if (ruby.status !== 0) {
    t.skip('Ruby with Psych is not available');
    return;
  }

  const probeRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-ruby-yaml-'));
  const fakeBin = path.join(probeRoot, 'bin');
  const fakePython = path.join(fakeBin, 'python3');
  const singlePath = path.join(probeRoot, 'single.yml');
  const multiplePath = path.join(probeRoot, 'multiple.yml');
  const emptyFirstPath = path.join(probeRoot, 'empty-first.yml');
  const taggedPath = path.join(probeRoot, 'tagged.yml');
  const originalPath = process.env.PATH;
  try {
    await mkdir(fakeBin);
    await writeFile(fakePython, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    await chmod(fakePython, 0o700);
    await writeFile(singlePath, 'name: single\njobs: {}\n');
    await writeFile(multiplePath, [
      'name: first',
      'jobs: {}',
      '---',
      'name: second',
      'jobs: {}',
      '',
    ].join('\n'));
    await writeFile(emptyFirstPath, [
      '---',
      '# first document intentionally empty',
      '---',
      'name: second',
      'jobs: {}',
      '',
    ].join('\n'));
    await writeFile(taggedPath, [
      'name: tagged',
      `${VERBATIM_STRING_TAG} env:`,
      '  RELAY_PLATFORM_URL: file:///tmp/injected-platform.mjs',
      'jobs: {}',
      '',
    ].join('\n'));
    process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
    const parser = findYamlParser();
    assert.equal(parser?.command, 'ruby');
    const single = spawnSync(
      parser.command,
      [...parser.args, singlePath],
      { encoding: 'utf8' },
    );
    assert.equal(single.status, 0, `${single.stdout}\n${single.stderr}`);
    const multiple = spawnSync(
      parser.command,
      [...parser.args, multiplePath],
      { encoding: 'utf8' },
    );
    assert.notEqual(
      multiple.status,
      0,
      'Ruby fallback accepted a workflow with multiple YAML documents',
    );
    const emptyFirst = spawnSync(
      parser.command,
      [...parser.args, emptyFirstPath],
      { encoding: 'utf8' },
    );
    assert.notEqual(
      emptyFirst.status,
      0,
      'Ruby fallback accepted an empty first YAML document',
    );
    const tagged = spawnSync(
      parser.command,
      [...parser.args, taggedPath],
      { encoding: 'utf8' },
    );
    assert.notEqual(
      tagged.status,
      0,
      'Ruby fallback accepted an explicit YAML tag',
    );
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(probeRoot, { recursive: true, force: true });
  }
});

test('node-test mode runs the complete collaboration gate and all planned cases', {
  timeout: 35 * 60_000,
}, async (t) => {
  if (process.env.RELAY_SKIP_FULL_GATE === '1') {
    t.skip('RELAY_SKIP_FULL_GATE=1（完整 gate 另由 node scripts/smoke-collab.mjs 单独执行）');
    return;
  }
  const probeRoot = await mkdtemp(path.join(os.tmpdir(), 'relay-node-test-gate-'));
  const evidencePath = path.join(probeRoot, 'offline-evidence.json');
  const cleanEnv = { ...process.env };
  for (const name of [
    'NODE_TEST_CONTEXT',
    'RELAY_COLLAB_OFFLINE_NONCE',
  ]) {
    delete cleanEnv[name];
  }
  const env = {
    ...cleanEnv,
    RELAY_COLLAB_GATE_TIMEOUT_MS: '1800000',
    RELAY_COLLAB_SUITE_TIMEOUT_MS: '900000',
    RELAY_COLLAB_OFFLINE_EVIDENCE_OUTPUT: evidencePath,
  };
  try {
    const planRun = spawnSync(process.execPath, ['scripts/smoke-collab.mjs', '--plan'], {
      cwd: ROOT,
      encoding: 'utf8',
      env,
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(planRun.status, 0, `${planRun.stdout}\n${planRun.stderr}`);
    const plan = JSON.parse(planRun.stdout);

    const gateRun = spawnSync(
      process.execPath,
      ['--test', 'scripts/smoke-collab.mjs'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env,
        timeout: 30 * 60_000,
        maxBuffer: 128 * 1024 * 1024,
      },
    );
    const gateOutput = `${gateRun.stdout}\n${gateRun.stderr}`;
    assert.equal(gateRun.status, 0, gateOutput.slice(-20_000));
    assert.match(gateOutput, /collaboration_gate_runs_all_required_cases/);

    const diagnostic = (label) => {
      const matches = [...gateOutput.matchAll(new RegExp(`\\b${label}\\s+(\\d+)\\s*$`, 'gm'))];
      return Number(matches.at(-1)?.[1]);
    };
    assert.equal(diagnostic('tests'), 1);
    assert.equal(diagnostic('pass'), 1);
    assert.equal(diagnostic('fail'), 0);

    const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    assert.equal(evidence.contract, 'relay-collab-offline-gate-v2');
    assert.equal(evidence.summary.suites, plan.caseInventory.suiteCount);
    assert.equal(evidence.summary.failed, 0);
    const evidenceSuites = new Map(evidence.suites.map((suite) => [suite.path, suite]));
    for (const plannedSuite of plan.requiredSuites) {
      const observedSuite = evidenceSuites.get(plannedSuite.path);
      assert.ok(observedSuite, `missing suite evidence: ${plannedSuite.path}`);
      assert.equal(observedSuite.status, 'passed');
      assert.equal(observedSuite.caseEvidence.expectedCases.length, plannedSuite.cases);
    }
    assert.equal(evidence.summary.expectedCases, plan.caseInventory.caseCount);
    assert.equal(
      evidence.summary.observedCases + evidence.summary.notRunCases,
      plan.caseInventory.caseCount,
    );
    assert.ok(evidence.summary.observedCases > 0);
    assert.equal(evidence.providerRunsStarted, false);
  } finally {
    await rm(probeRoot, { recursive: true, force: true });
  }
});
