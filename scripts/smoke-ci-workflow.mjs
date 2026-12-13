#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateRequiredWorkflowJob } from './collab-gate-evidence.mjs';
import { expandScript } from './fixtures/npm-script-chain.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const CI_PATH = path.join(WORKFLOW_DIR, 'ci.yml');
const MAINTENANCE_PATH = path.join(WORKFLOW_DIR, 'ci-maintenance.yml');
const RUNNER_ASSERTION_PATH = path.join(WORKFLOW_DIR, 'assert-runner.mjs');
const PACKAGE_PATH = path.join(ROOT, 'package.json');

const COLLAB_GATE = 'node scripts/smoke-collab.mjs';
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
];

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
        'require "yaml"; ARGV.each { |filename| YAML.parse_file(filename) }',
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
  assert.equal(testCommands.length, 43);
  assert.equal(new Set(testCommands).size, 43);
  assert.match(packageJson.scripts.test, /^npm run test:core && npm run test:collab$/);
});

test('standard CI uses explicit per-OS matrix rows without CI_RUNNER', () => {
  const ci = read(CI_PATH);
  const core = jobBlock(ci, 'core');

  assert.match(ci, /^on:\r?\n  push:/m);
  assert.match(ci, /^  pull_request:/m);
  assert.match(ci, /^  merge_group:/m);
  assert.doesNotMatch(ci, /CI_RUNNER|vars\.CI_RUNNER/);
  for (const job of ['workflow-hygiene', 'core', 'collab-protocol', 'collab-fence']) {
    assert.doesNotMatch(jobBlock(ci, job), /^ +continue-on-error:/m);
  }
  assert.doesNotMatch(ci, /^    paths:/m);

  assert.match(core, /name: relay-core-\$\{\{ matrix\.os \}\}-\$\{\{ matrix\.arch \}\}-node\$\{\{ matrix\.node \}\}/);
  assert.match(core, /runs-on: \$\{\{ matrix\.runner \}\}/);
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

test('CI_RUNNER is isolated to a trusted manual maintenance workflow', () => {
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
