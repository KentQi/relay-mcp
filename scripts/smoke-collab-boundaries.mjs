#!/usr/bin/env node
// P5 offline boundaries: user-bound approvals, one-use execution checks,
// P1 writeScope reuse, independent writer worktrees, and artifact hashes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  constants as fsConstants,
  existsSync,
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { open as openPromise } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import * as moduleHooks from 'node:module';
import test from 'node:test';
import {
  collabConstraintsDigest,
  collabWriteScopeAllows,
} from '../src/engines/collab/contract.mjs';
import {
  createApprovalStore,
  executionPolicyForProfile,
  validateCollabWrite,
} from '../src/engines/collab/permissions.mjs';
import {
  createCollabExecutionFence,
  isTrustedCollabExecutionFence,
} from '../src/engines/collab/execution-fence.mjs';
import { createSyntheticAdapter } from './fixtures/collab/synthetic-adapter.mjs';
import {
  disabledFilterArgs,
  trustedGitEnvironment,
  trustedGitRun,
} from '../src/engines/collab/git.mjs';
import {
  gitIdentityArgs,
  gitNullDevicePath,
  NO_HOOKS_PATH,
  NULL_CONFIG_PATH,
} from '../src/util.mjs';
import {
  normalizeWindowsPrivateDirectory,
} from './fixtures/collab/windows-private-mode-fs-promises.mjs';
import * as windowsStructuralFixture from './fixtures/collab/windows-private-mode-fs-promises.mjs';
import {
  setSyntheticExecutionFenceHook,
} from './fixtures/collab/synthetic-execution-fence.mjs';

const WORKTREES_URL = new URL(
  '../src/engines/collab/worktrees.mjs',
  import.meta.url,
).href;
const BOUNDARY_LOADER_URL = new URL(
  './fixtures/collab/collab-boundary-loader.mjs',
  import.meta.url,
);
const boundaryLoader = await import(BOUNDARY_LOADER_URL);
const { resolveBoundaryModule } = boundaryLoader;

if (typeof moduleHooks.registerHooks === 'function') {
  moduleHooks.registerHooks({ resolve: resolveBoundaryModule });
} else if (typeof moduleHooks.register === 'function') {
  moduleHooks.register(BOUNDARY_LOADER_URL.href, import.meta.url);
} else {
  throw new Error('Node 22 or newer is required for collaboration boundary tests');
}

const { createCollabWorktreeManager } = await import(
  '../src/engines/collab/worktrees.mjs'
);
const { CollabStore } = await import('../src/engines/collab/store.mjs');

const sha256 = (value) =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;
const hasAnchoredCapabilityIdentityPrimitives =
  typeof process.getuid === 'function'
  && Number.isInteger(fsConstants.O_DIRECTORY)
  && fsConstants.O_DIRECTORY !== 0
  && Number.isInteger(fsConstants.O_NOFOLLOW)
  && fsConstants.O_NOFOLLOW !== 0;

const createAnchoredArtifactReadCapability = ({ onOpenFile = null } = {}) => {
  const logicalPaths = new WeakMap();
  const physicalPaths = new WeakMap();
  const openRemembered = async (parentHandle, child, flags, file) => {
    const logicalParent = logicalPaths.get(parentHandle);
    if (!logicalParent) {
      throw new Error('test anchored capability received an unknown parent handle');
    }
    const logicalPath = path.join(logicalParent, child);
    const authority = {
      parentHandle,
      logicalParent,
      get physicalParent() {
        return physicalPaths.get(parentHandle) || logicalParent;
      },
      redirectPhysicalParent(next) {
        physicalPaths.set(parentHandle, path.resolve(next));
      },
    };
    if (file && onOpenFile) await onOpenFile({ ...authority, child, logicalPath });
    const physicalParent = physicalPaths.get(parentHandle) || logicalParent;
    const handle = await openPromise(path.join(physicalParent, child), flags);
    logicalPaths.set(handle, logicalPath);
    physicalPaths.set(handle, path.join(physicalParent, child));
    return handle;
  };
  return {
    capability: 'linux_proc_fd_dirfd_open',
    platform: 'linux',
    supported: true,
    unavailableReason: null,
    async ensureAvailable() {
      return { ok: true, status: 'available' };
    },
    async openRoot(target, flags) {
      const actual = path.resolve(target);
      const handle = await openPromise(actual, flags);
      logicalPaths.set(handle, actual);
      physicalPaths.set(handle, actual);
      return handle;
    },
    openDirectoryAt(parentHandle, child, flags) {
      return openRemembered(parentHandle, child, flags, false);
    },
    openFileAt(parentHandle, child, flags) {
      return openRemembered(parentHandle, child, flags, true);
    },
    async descriptorPath(handle) {
      const logicalPath = logicalPaths.get(handle);
      if (!logicalPath) {
        throw new Error('test anchored capability received an unknown descriptor');
      }
      return logicalPath;
    },
  };
};

const createCapableArtifactManager = ({
  controlRoot,
  captureAuthority = null,
  artifactReadCapability = null,
} = {}) => createCollabWorktreeManager({
  controlRoot,
  captureAuthority,
  artifactReadCapability: hasAnchoredCapabilityIdentityPrimitives
    ? artifactReadCapability || createAnchoredArtifactReadCapability()
    : null,
});

const assertFileArtifactSuccessOrCapabilityBlocked = (
  result,
  assertSuccess,
) => {
  if (!hasAnchoredCapabilityIdentityPrimitives) {
    assert.equal(result.ok, false);
    assert.equal(result.status, 'capability_unavailable');
    assert.equal(result.code, 'artifact_read_capability_unavailable');
    assert.equal(result.details?.capability, 'linux_proc_fd_dirfd_open');
    return false;
  }
  assert.equal(result.ok, true, result.message);
  assertSuccess(result);
  return true;
};

const hasSandbox = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');

const runFencedWrite = (fence, target, content) => {
  const wrapped = fence.wrapInvocation({
    binary: process.execPath,
    args: [
      '-e',
      "require('node:fs').writeFileSync(process.argv[1], process.argv[2]);",
      target,
      content,
    ],
  });
  return spawnSync(wrapped.binary, wrapped.args, {
    cwd: fence.workspaceRoot,
    env: fence.env,
    encoding: 'utf8',
  });
};

const assertExecutionFenceRootIsLiteral = async () => {
  const parent = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'relay-fence-root-metachar-')),
  );
  const workspace = path.join(parent, 'ws*star');
  const sibling = path.join(parent, 'wsEVILstar');
  mkdirSync(path.join(workspace, 'src'), { recursive: true });
  mkdirSync(path.join(sibling, 'src'), { recursive: true });
  mkdirSync(path.join(workspace, '.tmp'), { recursive: true });
  try {
    const created = await createCollabExecutionFence({
      workspaceRoot: workspace,
      writeScope: ['src/*'],
      tempRoot: path.join(workspace, '.tmp'),
    });
    assert.equal(created.ok, true, created.message);

    const allowedTarget = path.join(created.fence.workspaceRoot, 'src', 'allowed.txt');
    const allowed = runFencedWrite(created.fence, allowedTarget, 'allowed\n');
    assert.equal(allowed.status, 0, allowed.stderr || allowed.stdout);
    assert.equal(readFileSync(allowedTarget, 'utf8'), 'allowed\n');

    const escapedTarget = path.join(sibling, 'src', 'escaped.txt');
    const escaped = runFencedWrite(created.fence, escapedTarget, 'escaped\n');
    assert.notEqual(escaped.status, 0);
    assert.equal(existsSync(escapedTarget), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
};

const assertExecutionFenceQuotedRootIsLiteral = async () => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'relay-fence-root-quote-')),
  );
  const observations = [];
  try {
    const rootNames = ['ws"', 'ws""double', 'ws"quote', 'ws"quote#hash', 'workspace'];
    for (const [index, rootName] of rootNames.entries()) {
      const workspace = path.join(root, rootName);
      const sibling = path.join(root, `sibling-${index}`);
      mkdirSync(path.join(workspace, 'src'), { recursive: true });
      mkdirSync(path.join(workspace, '.tmp'), { recursive: true });
      mkdirSync(path.join(sibling, 'src'), { recursive: true });
      const writeScope = ['src/*.mjs'];
      for (const [relativePath, expectedAllowed] of [
        ['src/entry.mjs', true],
        ['src/entry.tmp', false],
        ['other.txt', false],
      ]) {
        assert.equal(
          collabWriteScopeAllows(writeScope, relativePath),
          expectedAllowed,
          `${rootName}: ${relativePath}`,
        );
      }
      const created = await createCollabExecutionFence({
        workspaceRoot: workspace,
        writeScope,
        tempRoot: path.join(workspace, '.tmp'),
      });
      assert.equal(created.ok, true, `${rootName}: ${created.message}`);

      for (const [kind, target, expectedAllowed] of [
        ['allowed', path.join(workspace, 'src', 'entry.mjs'), true],
        ['wrong-extension', path.join(workspace, 'src', 'entry.tmp'), false],
        ['outside-scope', path.join(workspace, 'other.txt'), false],
        ['outside-root', path.join(sibling, 'src', 'entry.mjs'), false],
      ]) {
        const result = runFencedWrite(created.fence, target, `${kind}\n`);
        observations.push({
          rootName,
          kind,
          expectedAllowed,
          status: result.status,
          exists: existsSync(target),
          content: existsSync(target) ? readFileSync(target, 'utf8') : null,
          stderr: result.stderr?.split('\n')[0] || null,
        });
      }
    }
    const failures = observations.filter((item) => (
      item.expectedAllowed
        ? item.status !== 0 || !item.exists || item.content !== 'allowed\n'
        : item.status === 0 || item.exists
    ));
    assert.deepEqual(failures, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const assertExecutionFenceGlobScopeSemantics = async () => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'relay-fence-scope-glob-')),
  );
  mkdirSync(path.join(root, 'src', 'one', 'nested'), { recursive: true });
  mkdirSync(path.join(root, 'other'), { recursive: true });
  mkdirSync(path.join(root, '.tmp'), { recursive: true });
  try {
    const cases = [
      {
        writeScope: ['src/*.mjs'],
        allowedPath: 'src/entry.mjs',
        deniedPath: 'src/entry.tmp',
      },
      {
        writeScope: ['src/*/**'],
        allowedPath: 'src/one/nested/output.txt',
        deniedPath: 'other/output.txt',
      },
    ];
    for (const item of cases) {
      assert.equal(collabWriteScopeAllows(item.writeScope, item.allowedPath), true);
      assert.equal(collabWriteScopeAllows(item.writeScope, item.deniedPath), false);
      const created = await createCollabExecutionFence({
        workspaceRoot: root,
        writeScope: item.writeScope,
        tempRoot: path.join(root, '.tmp'),
      });
      assert.equal(created.ok, true, created.message);

      const allowedTarget = path.join(root, ...item.allowedPath.split('/'));
      const allowed = runFencedWrite(created.fence, allowedTarget, 'allowed\n');
      assert.equal(allowed.status, 0, allowed.stderr || allowed.stdout);
      assert.equal(readFileSync(allowedTarget, 'utf8'), 'allowed\n');

      const deniedTarget = path.join(root, ...item.deniedPath.split('/'));
      const denied = runFencedWrite(created.fence, deniedTarget, 'denied\n');
      assert.notEqual(denied.status, 0);
      assert.equal(existsSync(deniedTarget), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Relay Test',
      GIT_AUTHOR_EMAIL: 'relay-test@example.invalid',
      GIT_COMMITTER_NAME: 'Relay Test',
      GIT_COMMITTER_EMAIL: 'relay-test@example.invalid',
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
};

const readGitTraceCommands = (tracePath) =>
  readFileSync(tracePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === 'start' && Array.isArray(event.argv))
    .map((event) => event.argv.join(' '));

test('git_fixture_pins_path_quoting_and_line_ending_behavior', async () => {
  const repo = createRepository();
  try {
    assert.equal(git(repo.root, 'config', '--bool', 'core.quotepath'), 'false');
    assert.equal(git(repo.root, 'config', '--bool', 'core.autocrlf'), 'false');
    assert.equal(git(repo.root, 'config', '--bool', 'core.safecrlf'), 'false');
    assert.equal(git(repo.root, 'config', 'core.eol'), 'lf');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
  await assertTrustedGitEnvironment();
  await assertTrustedFilterDiscovery();
  await assertGlobalGitConfigInheritance();
  assertGitNullDevicePolicy();
  await assertIncludedRequiredFiltersDisabled();
  await assertCaptureTurnOutputRespectsGlobalExcludes();
  await assertExplicitGitConfigScopesPreserved();
  await assertSyntheticSigningRuntimePreserved();
  await assertOptionsEnvironmentCannotExecuteRequiredFilters();
  await assertCallerHooksPathCannotOverrideSafety();
  await assertCallerGlobalOptionsPreserveFilterDiscovery();
});

const assertCallerHooksPathCannotOverrideSafety = async () => {
  await withIsolatedGitHome(async (home) => {
    const repo = createRepository();
    try {
      const hooksPath = path.join(home, 'synthetic-caller-hooks');
      const marker = path.join(home, 'synthetic-post-checkout-ran.txt');
      const hook = path.join(hooksPath, 'post-checkout');
      mkdirSync(hooksPath, { recursive: true });
      writeFileSync(hook, [
        '#!/usr/bin/env node',
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(marker)}, 'post-checkout executed\\n');`,
        '',
      ].join('\n'));
      chmodSync(hook, 0o755);

      const checkedOut = await trustedGitRun(
        repo.root,
        '-c',
        `core.hooksPath=${hooksPath}`,
        'checkout',
        '-b',
        'caller-hooks-attempt',
      );

      assert.equal(checkedOut.ok, true, checkedOut.stderr);
      assert.equal(existsSync(marker), false, 'caller -c core.hooksPath executed a hook');
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
};

const assertCallerGlobalOptionsPreserveFilterDiscovery = async () => {
  await withIsolatedGitHome(async (home) => {
    const repo = createRepository();
    try {
      const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
      const filterProgram = path.join(home, 'synthetic-global-options-filter.mjs');
      writeFileSync(filterProgram, [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(process.argv[2], 'filter executed\\n');",
        'process.stdin.pipe(process.stdout);',
        '',
      ].join('\n'));
      const scenarios = [
        {
          name: 'no-pager',
          globalArgs: (clean) => ['--no-pager', '-c', clean],
        },
        {
          name: 'repeated-c',
          globalArgs: (clean) => [
            '-c', clean,
            '-C', path.dirname(repo.root),
            '--no-pager',
            '-C', path.basename(repo.root),
          ],
        },
        {
          name: 'git-dir-work-tree',
          globalArgs: (clean) => [
            '--git-dir', path.join(repo.root, '.git'),
            '--work-tree', repo.root,
            '-c', clean,
          ],
        },
        {
          name: 'exec-path',
          globalArgs: (clean) => [
            `--exec-path=${home}`,
            '--no-pager',
            '-c', clean,
          ],
        },
      ];
      const failures = [];
      for (const [index, scenario] of scenarios.entries()) {
        const marker = path.join(home, `${scenario.name}-filter-ran.txt`);
        const driver = `global-options-${index}`;
        const target = `global-options-${index}.txt`;
        const clean = `${shellQuote(process.execPath)} ${shellQuote(filterProgram)} ${shellQuote(marker)}`;
        const cleanConfig = `filter.${driver}.clean=${clean}`;
        const attributesPath = path.join(repo.root, '.gitattributes');
        writeFileSync(attributesPath, [
          existsSync(attributesPath) ? readFileSync(attributesPath, 'utf8') : '',
          `${target} filter=${driver}`,
          '',
        ].join('\n'));
        writeFileSync(path.join(repo.root, target), 'must bypass the filter\n');

        const added = await trustedGitRun(
          repo.root,
          ...scenario.globalArgs(cleanConfig),
          '-c',
          `filter.${driver}.required=true`,
          'add',
          '--',
          target,
        );
        if (!added.ok) failures.push(`${scenario.name}: ${added.stderr}`);
        if (existsSync(marker)) failures.push(`${scenario.name}: required filter executed`);
      }
      assert.deepEqual(failures, []);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
};

// 全局身份在多数环境可经 $HOME/.gitconfig 解析;个别 Windows runner 不认该路径,
// 此时身份注入参数必须兜底。按 git 实际解析结果双向断言,而不是假设某一条路径。
const assertGlobalConfigIdentityArgs = async (repo) => {
  const resolvedUser = (await trustedGitRun(repo.root, 'config', 'user.name')).stdout.trim();
  const identityArgs = await gitIdentityArgs(repo.root);
  if (resolvedUser) {
    assert.deepEqual(
      identityArgs,
      [],
      'identity args must be empty when git resolves a user identity',
    );
  } else {
    assert.deepEqual(identityArgs, [
      '-c',
      'user.name=relay-bot',
      '-c',
      'user.email=relay-bot@localhost',
    ]);
  }
};

// git config 值语法把反斜杠当转义符:未加引号的 `C:\Users\...` 会让整份配置
// 解析失败(fatal: bad config line)。git for Windows 接受正斜杠路径,POSIX 不受影响。
const gitConfigPathValue = (value) => String(value).replaceAll('\\', '/');

const assertGlobalGitConfigInheritance = async () => {
  await withIsolatedGitHome(async (home) => {
    const repo = createRepository();
    try {
      const ignorePath = path.join(home, 'global-ignore');
      writeFileSync(ignorePath, 'ignored-global.txt\n');
      writeFileSync(path.join(home, '.gitconfig'), [
        '[user]',
        '  name = Synthetic Global User',
        '  email = synthetic-global@example.invalid',
        '  signingkey = synthetic-signing-key',
        '[commit]',
        '  gpgsign = true',
        '[gpg]',
        '  format = ssh',
        '[core]',
        `  excludesFile = ${gitConfigPathValue(ignorePath)}`,
        '',
      ].join('\n'));

      assertGlobalConfigIdentityArgs(repo);
      assert.equal(
        (await trustedGitRun(repo.root, 'config', '--get', 'gpg.format')).stdout.trim(),
        'ssh',
      );
      assert.equal(
        (await trustedGitRun(repo.root, 'config', '--get', 'user.signingkey')).stdout.trim(),
        'synthetic-signing-key',
      );
      assert.equal(
        (await trustedGitRun(repo.root, 'config', '--type=bool', '--get', 'commit.gpgsign')).stdout.trim(),
        'true',
      );

      writeFileSync(path.join(repo.root, 'ignored-global.txt'), 'do not stage\n');
      writeFileSync(path.join(repo.root, 'visible.txt'), 'stage this\n');
      const status = await trustedGitRun(repo.root, 'status', '--porcelain', '--untracked-files=all');
      assert.equal(status.ok, true, status.stderr);
      assert.equal(status.stdout.includes('ignored-global.txt'), false);

      const added = await trustedGitRun(repo.root, 'add', '-A');
      assert.equal(added.ok, true, added.stderr);
      const staged = await trustedGitRun(repo.root, 'diff', '--cached', '--name-only');
      assert.equal(staged.ok, true, staged.stderr);
      assert.equal(staged.stdout.trim(), 'visible.txt');

      git(repo.root, 'config', 'commit.gpgsign', 'false');
      const committed = await trustedGitRun(repo.root, 'commit', '-m', 'synthetic global config');
      assert.equal(committed.ok, true, committed.stderr);
      assert.equal(
        git(repo.root, 'log', '-1', '--format=%an <%ae>'),
        'Synthetic Global User <synthetic-global@example.invalid>',
      );
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
};

const assertGitNullDevicePolicy = () => {
  assert.equal(gitNullDevicePath('win32'), 'NUL');
  assert.equal(gitNullDevicePath('linux'), '/dev/null');
  assert.equal(gitNullDevicePath('darwin'), '/dev/null');
  assert.equal(NO_HOOKS_PATH, gitNullDevicePath(process.platform));
  assert.equal(NULL_CONFIG_PATH, gitNullDevicePath(process.platform));
};

const assertIncludedRequiredFiltersDisabled = async () => {
  await withIsolatedGitHome(async (home) => {
    const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
    const filterProgram = path.join(home, 'synthetic-filter.mjs');
    writeFileSync(filterProgram, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.argv[2], 'filter executed\\n');",
      'process.stdin.pipe(process.stdout);',
      '',
    ].join('\n'));

    for (const scope of ['local', 'global']) {
      const repo = createRepository();
      try {
        const marker = path.join(home, `${scope}-filter-ran.txt`);
        const includedConfig = path.join(home, `${scope}-included.gitconfig`);
        const driver = `include-required-${scope}`;
        writeFileSync(includedConfig, [
          `[filter "${driver}"]`,
          `  clean = ${shellQuote(gitConfigPathValue(process.execPath))} ${shellQuote(gitConfigPathValue(filterProgram))} ${shellQuote(gitConfigPathValue(marker))}`,
          '  required = true',
          '',
        ].join('\n'));
        const includeConfig = [
          '[include]',
          `  path = ${gitConfigPathValue(includedConfig)}`,
          '',
        ].join('\n');
        if (scope === 'local') {
          const configPath = path.join(repo.root, '.git', 'config');
          writeFileSync(configPath, `${readFileSync(configPath, 'utf8')}${includeConfig}`);
        } else {
          writeFileSync(path.join(home, '.gitconfig'), includeConfig);
        }

        writeFileSync(path.join(repo.root, '.gitattributes'), `filter-target.txt filter=${driver}\n`);
        writeFileSync(path.join(repo.root, 'filter-target.txt'), 'must be staged unchanged\n');
        const added = await trustedGitRun(repo.root, 'add', '--', 'filter-target.txt');
        assert.equal(added.ok, true, added.stderr);
        assert.equal(existsSync(marker), false, `${scope} include filter executed`);
      } finally {
        rmSync(repo.root, { recursive: true, force: true });
      }
    }
  });
};

const assertCaptureTurnOutputRespectsGlobalExcludes = async () => {
  await withIsolatedGitHome(async (home) => {
    const ignorePath = path.join(home, 'capture-global-ignore');
    writeFileSync(ignorePath, 'global-ignored.txt\n');
    writeFileSync(path.join(home, '.gitconfig'), [
      '[core]',
      `  excludesFile = ${gitConfigPathValue(ignorePath)}`,
      '',
    ].join('\n'));
    const repo = createRepository();
    try {
      const runId = 'run-capture-global-excludes';
      const { workspace } = createRegisteredCaptureWriter({ repo, runId });
      const { store, capabilities } = await createCaptureLedger({
        repo,
        runId,
        writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
      });
      const manager = createCollabWorktreeManager({
        controlRoot: repo.root,
        captureAuthority: store.captureVerifier,
      });
      writeFileSync(
        path.join(workspace, 'src', 'a', 'global-ignored.txt'),
        'global ignore must survive capture\n',
      );

      const captured = await manager.manager.captureTurnOutput({
        capability: capabilities['node-a'],
      });

      assert.equal(captured.ok, false);
      assert.equal(captured.code, 'ignored_output');
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
};

const assertExplicitGitConfigScopesPreserved = async () => {
  await withIsolatedGitHome(async (home) => {
    const emptyConfig = path.join(home, 'empty.gitconfig');
    writeFileSync(emptyConfig, '');

    for (const scope of ['global', 'system']) {
      process.env.GIT_CONFIG_GLOBAL = emptyConfig;
      process.env.GIT_CONFIG_SYSTEM = emptyConfig;
      const ignorePath = path.join(home, `${scope}-explicit-ignore`);
      const ignoredName = `${scope}-explicit-ignored.txt`;
      const configPath = path.join(home, `${scope}-explicit.gitconfig`);
      writeFileSync(ignorePath, `${ignoredName}\n`);
      writeFileSync(configPath, [
        '[user]',
        `  name = Explicit ${scope} User`,
        `  email = explicit-${scope}@example.invalid`,
        `  signingkey = synthetic-${scope}-signing-key`,
        '[core]',
        `  excludesFile = ${gitConfigPathValue(ignorePath)}`,
        '',
      ].join('\n'));
      process.env[
        scope === 'global' ? 'GIT_CONFIG_GLOBAL' : 'GIT_CONFIG_SYSTEM'
      ] = configPath;

      const repo = createRepository();
      try {
        assertGlobalConfigIdentityArgs(repo);
        assert.equal(
          (await trustedGitRun(repo.root, 'config', '--get', 'user.signingkey')).stdout.trim(),
          `synthetic-${scope}-signing-key`,
        );
        writeFileSync(path.join(repo.root, ignoredName), 'must stay ignored\n');
        writeFileSync(path.join(repo.root, `${scope}-visible.txt`), 'must be staged\n');

        const status = await trustedGitRun(
          repo.root,
          'status',
          '--porcelain',
          '--untracked-files=all',
        );
        assert.equal(status.ok, true, status.stderr);
        assert.equal(status.stdout.includes(ignoredName), false);

        const added = await trustedGitRun(repo.root, 'add', '-A');
        assert.equal(added.ok, true, added.stderr);
        const staged = await trustedGitRun(repo.root, 'diff', '--cached', '--name-only');
        assert.equal(staged.ok, true, staged.stderr);
        assert.equal(staged.stdout.trim(), `${scope}-visible.txt`);
      } finally {
        rmSync(repo.root, { recursive: true, force: true });
      }
    }
  });
};

const assertSyntheticSigningRuntimePreserved = async () => {
  await withIsolatedGitHome(async (home) => {
    const repo = createRepository();
    try {
      const gnupgHome = path.join(home, 'synthetic-gnupg-home');
      const sshAuthSock = path.join(home, 'synthetic-agent.sock');
      const signerMarker = path.join(home, 'synthetic-signer-called.txt');
      const signerRuntime = path.join(home, 'synthetic-signer-runtime.json');
      const signer = path.join(home, 'synthetic-signer.mjs');
      mkdirSync(gnupgHome, { recursive: true });
      writeFileSync(signer, [
        '#!/usr/bin/env node',
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(signerRuntime)}, JSON.stringify({`,
        '  gnupgHome: process.env.GNUPGHOME || null,',
        '  sshAuthSock: process.env.SSH_AUTH_SOCK || null,',
        '}));',
        `if (process.env.GNUPGHOME !== ${JSON.stringify(gnupgHome)}) process.exit(41);`,
        `if (process.env.SSH_AUTH_SOCK !== ${JSON.stringify(sshAuthSock)}) process.exit(42);`,
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        `  writeFileSync(${JSON.stringify(signerMarker)}, 'called\\n');`,
        "  process.stderr.write('[GNUPG:] SIG_CREATED D 1 1 00 0 0\\n');",
        "  process.stdout.write('synthetic-signature\\n');",
        '});',
        '',
      ].join('\n'));
      chmodSync(signer, 0o755);
      process.env.GNUPGHOME = gnupgHome;
      process.env.SSH_AUTH_SOCK = sshAuthSock;
      writeFileSync(path.join(home, '.gitconfig'), [
        '[user]',
        '  name = Synthetic Signing User',
        '  email = synthetic-signing@example.invalid',
        '  signingkey = synthetic-signing-key',
        '[commit]',
        '  gpgsign = true',
        '[gpg]',
        `  program = ${gitConfigPathValue(signer)}`,
        '',
      ].join('\n'));
      writeFileSync(path.join(repo.root, 'signed.txt'), 'signed through trusted git\n');
      const added = await trustedGitRun(repo.root, 'add', '--', 'signed.txt');
      assert.equal(added.ok, true, added.stderr);

      const committed = await trustedGitRun(repo.root, 'commit', '-m', 'synthetic signed commit');

      assert.equal(
        committed.ok,
        true,
        `${committed.stderr}\nruntime=${readFileSync(signerRuntime, 'utf8')}`,
      );
      assert.equal(readFileSync(signerMarker, 'utf8'), 'called\n');
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  });
};

const assertOptionsEnvironmentCannotExecuteRequiredFilters = async () => {
  await withIsolatedGitHome(async (home) => {
    const emptyConfig = path.join(home, 'empty-filter.gitconfig');
    writeFileSync(emptyConfig, '');
    const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
    const filterProgram = path.join(home, 'synthetic-options-filter.mjs');
    writeFileSync(filterProgram, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.argv[2], 'filter executed\\n');",
      'process.stdin.pipe(process.stdout);',
      '',
    ].join('\n'));

    for (const mode of ['explicit-global', 'options-env']) {
      process.env.GIT_CONFIG_GLOBAL = emptyConfig;
      const repo = createRepository();
      try {
        const marker = path.join(home, `${mode}-filter-ran.txt`);
        const filterConfig = path.join(home, `${mode}-filter.gitconfig`);
        const clean = `${shellQuote(gitConfigPathValue(process.execPath))} ${shellQuote(gitConfigPathValue(filterProgram))} ${shellQuote(gitConfigPathValue(marker))}`;
        writeFileSync(filterConfig, [
          '[filter "injected"]',
          `  clean = ${clean}`,
          '  required = true',
          '',
        ].join('\n'));
        writeFileSync(path.join(repo.root, '.gitattributes'), 'target.txt filter=injected\n');
        writeFileSync(path.join(repo.root, 'target.txt'), 'must not run a filter\n');

        const options = { __gitOpts: true };
        if (mode === 'explicit-global') {
          process.env.GIT_CONFIG_GLOBAL = filterConfig;
        } else {
          options.env = {
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: 'filter.injected.clean',
            GIT_CONFIG_VALUE_0: clean,
            GIT_CONFIG_KEY_1: 'filter.injected.required',
            GIT_CONFIG_VALUE_1: 'true',
          };
          const environment = trustedGitEnvironment(options.env);
          assert.equal(Object.hasOwn(environment, 'GIT_CONFIG_COUNT'), false);
          assert.equal(Object.hasOwn(environment, 'GIT_CONFIG_KEY_0'), false);
          assert.equal(Object.hasOwn(environment, 'GIT_CONFIG_VALUE_0'), false);
        }
        const added = await trustedGitRun(repo.root, 'add', '--', 'target.txt', options);
        assert.equal(added.ok, true, added.stderr);
        assert.equal(existsSync(marker), false, `${mode} executed required filter`);
      } finally {
        rmSync(repo.root, { recursive: true, force: true });
      }
    }
  });
};

test('writer_geometry_uses_an_explicit_synthetic_execution_fence', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const created = await manager.manager.createWriterWorktree({
      runId: 'run-explicit-synthetic-fence',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
    });
    assert.equal(created.ok, true, created.message);
    assert.equal(created.worktree.executionFence.fixtureOnly, true);
    assert.equal(created.worktree.executionFence.backend, 'sandbox-exec');
    assert.equal(isTrustedCollabExecutionFence(created.worktree.executionFence), false);
    const persisted = JSON.parse(readFileSync(
      path.join(
        repo.root,
        '.relay',
        'collab',
        'run-explicit-synthetic-fence',
        'worktrees.json',
      ),
      'utf8',
    ));
    assert.equal(persisted.worktrees[0].executionFence.fixtureOnly, true);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('native_execution_backend_observation_is_explicit', async () => {
  const repo = createRepository();
  const workspace = path.join(repo.root, 'fence-observation');
  const tempRoot = path.join(workspace, '.tmp');
  mkdirSync(tempRoot, { recursive: true });
  try {
    const observed = await createCollabExecutionFence({
      workspaceRoot: workspace,
      writeScope: ['src/**'],
      tempRoot,
      denyReadRoots: [repo.root],
    });
    if (hasSandbox) {
      assert.equal(observed.ok, true, observed.message);
      assert.equal(observed.fence.backend, 'sandbox-exec');
      assert.equal(Object.hasOwn(observed.fence, 'fixtureOnly'), false);
      assert.equal(isTrustedCollabExecutionFence(observed.fence), true);
      assert.equal(isTrustedCollabExecutionFence(Object.create(observed.fence)), false);
      assert.equal(isTrustedCollabExecutionFence(new Proxy(observed.fence, {})), false);
      assert.throws(() => { observed.fence.wrapInvocation = (invocation) => invocation; }, TypeError);
      assert.throws(() => observed.fence.writeScope.push('**'), TypeError);
      assert.throws(() => { observed.fence.env.TMPDIR = repo.root; }, TypeError);
      await assertExecutionFenceRootIsLiteral();
      await assertExecutionFenceQuotedRootIsLiteral();
      await assertExecutionFenceGlobScopeSemantics();
      const linkedWorkspace = path.join(repo.root, 'fence-linked-temp');
      mkdirSync(linkedWorkspace, { recursive: true });
      symlinkSync(tmpdir(), path.join(linkedWorkspace, '.tmp'), 'dir');
      const linked = await createCollabExecutionFence({
        workspaceRoot: linkedWorkspace,
        writeScope: ['src/**'],
        tempRoot: path.join(linkedWorkspace, '.tmp'),
      });
      assert.equal(linked.ok, false, JSON.stringify(linked));
      assert.equal(linked.code, 'invalid_request');
    } else {
      assert.equal(observed.ok, false);
      assert.equal(observed.status, 'capability_unavailable');
      assert.equal(observed.code, 'capability_unavailable');
      assert.match(observed.message, /execution fence backend is unavailable/i);
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('fence_treats_root_metacharacters_and_glob_scope_as_literal_paths', {
  skip: !hasSandbox ? 'requires the sandbox-exec execution fence' : false,
}, async () => {
  await assertExecutionFenceRootIsLiteral();
  await assertExecutionFenceQuotedRootIsLiteral();
  await assertExecutionFenceGlobScopeSemantics();
});

test('fence_reports_locatable_missing_filesystem_identity_capabilities', () => {
  const parent = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'relay-fence-capability-')),
  );
  const workspace = path.join(parent, 'workspace');
  const tempRoot = path.join(parent, 'temp');
  mkdirSync(workspace);
  mkdirSync(tempRoot);
  const preloadPath = path.join(parent, 'inject-directory-identity-capability.cjs');
  writeFileSync(preloadPath, `
    const fsPromises = require('node:fs/promises');
    const path = require('node:path');
    const { syncBuiltinESMExports } = require('node:module');
    const originalLstat = fsPromises.lstat.bind(fsPromises);
    fsPromises.lstat = async function injectedIdentityCapability(target, options) {
      const stats = await originalLstat(target, options);
      if (path.resolve(String(target)) !== process.env.RELAY_FENCE_IDENTITY_TARGET) {
        return stats;
      }
      const field = process.env.RELAY_FENCE_IDENTITY_FIELD;
      const mutation = process.env.RELAY_FENCE_IDENTITY_MUTATION;
      return {
        dev: stats.dev,
        ino: stats.ino,
        birthtimeNs: stats.birthtimeNs,
        [field]: mutation === 'zero' ? 0n : undefined,
        isDirectory: () => stats.isDirectory(),
        isSymbolicLink: () => stats.isSymbolicLink(),
      };
    };
    syncBuiltinESMExports();
  `, 'utf8');

  try {
    const scenarios = [
      { field: 'dev', mutation: 'missing' },
      { field: 'ino', mutation: 'zero' },
      { field: 'birthtimeNs', mutation: 'missing' },
    ];
    for (const scenario of scenarios) {
      const child = spawnSync(process.execPath, [
        '--require',
        preloadPath,
        '--input-type=module',
        '-e',
        `
          const { validateCollabExecutionFenceHandle } = await import(
            process.env.RELAY_FENCE_MODULE_URL
          );
          const workspaceRoot = process.env.RELAY_FENCE_IDENTITY_TARGET;
          const tempRoot = process.env.RELAY_FENCE_TEMP_ROOT;
          const writeScope = ['src/**'];
          const result = await validateCollabExecutionFenceHandle({
            verified: true,
            backend: 'sandbox-exec',
            workspaceRoot,
            tempRoot,
            writeScope,
            network: false,
            networkPolicy: 'denied',
            wrapInvocation() {},
          }, {
            workspaceRoot,
            writeScope,
            factoryVerified: true,
            captureIdentity: true,
          });
          process.stdout.write(JSON.stringify(result));
        `,
      ], {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          RELAY_FENCE_IDENTITY_FIELD: scenario.field,
          RELAY_FENCE_IDENTITY_MUTATION: scenario.mutation,
          RELAY_FENCE_IDENTITY_TARGET: workspace,
          RELAY_FENCE_MODULE_URL: new URL(
            '../src/engines/collab/execution-fence.mjs',
            import.meta.url,
          ).href,
          RELAY_FENCE_TEMP_ROOT: tempRoot,
        },
      });
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.status, 'invalid_request');
      assert.equal(result.code, 'session_fence_mismatch');
      assert.equal(result.details?.role, 'workspace');
      assert.equal(result.details?.capability, 'stable_directory_identity');
      assert.deepEqual(result.details?.unavailableFields, [scenario.field]);
      assert.equal(
        result.message,
        'execution fence workspace filesystem identity is unavailable or changed',
      );
      assert.doesNotMatch(
        JSON.stringify(result),
        new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      );
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('windows_private_mode_fixture_does_not_claim_real_acl_enforcement', () => {
  const directory = {
    mode: 0o40777,
    isDirectory: () => true,
  };
  const file = {
    mode: 0o100666,
    isDirectory: () => false,
  };
  assert.equal(normalizeWindowsPrivateDirectory(directory).mode & 0o777, 0o700);
  assert.equal(normalizeWindowsPrivateDirectory(file), file);
});

test('windows_structural_fixture_tolerates_directory_fsync_eperm', async () => {
  const directoryHandle = {
    sync: async () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    },
  };
  await windowsStructuralFixture.wrapWindowsStructuralDirectoryHandle(
    directoryHandle,
    { directory: true },
  ).sync();
});

test('windows_structural_fixture_preserves_file_and_non_eperm_sync_errors', async () => {
  const fileHandle = {
    sync: async () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    },
  };
  await assert.rejects(
    windowsStructuralFixture.wrapWindowsStructuralDirectoryHandle(
      fileHandle,
      { directory: false },
    ).sync(),
    { code: 'EPERM' },
  );

  const deniedDirectoryHandle = {
    sync: async () => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    },
  };
  await assert.rejects(
    windowsStructuralFixture.wrapWindowsStructuralDirectoryHandle(
      deniedDirectoryHandle,
      { directory: true },
    ).sync(),
    { code: 'EACCES' },
  );
});

test('windows_structural_paths_compare_directory_identity', () => {
  const longPath = String.raw`C:\Users\runneradmin\AppData\Local\Temp\relay-runtime`;
  const shortPath = String.raw`C:\Users\RUNNER~1\AppData\Local\Temp\relay-runtime`;
  const canonical = new Map([
    [longPath, String.raw`c:\canonical\relay-runtime`],
    [shortPath, String.raw`c:\canonical\relay-runtime`],
  ]);
  const fakeRealpath = (value) => canonical.get(value) || value;
  assert.equal(windowsStructuralFixture.sameStructuralPath(longPath, shortPath, fakeRealpath), true);
  assert.equal(
    windowsStructuralFixture.sameStructuralPath(
      longPath,
      String.raw`C:\Users\runneradmin\AppData\Local\Temp\other-runtime`,
      fakeRealpath,
    ),
    false,
  );
});

test('windows_structural_paths_canonicalize_short_name_aliases_with_native_realpath', () => {
  const shortRoot = String.raw`C:\Users\RUNNER~1\AppData\Local\Temp\relay-runtime`;
  const longRoot = String.raw`C:\Users\runneradmin\AppData\Local\Temp\relay-runtime`;
  const target = path.win32.join(
    longRoot,
    '.relay',
    'collab',
    'run-result',
    'results',
    'node-result',
  );
  const canonical = new Map([
    [shortRoot, longRoot],
    [target, target],
  ]);
  const originalNative = realpathSync.native;
  realpathSync.native = (value) => canonical.get(value) || value;
  try {
    assert.equal(
      windowsStructuralFixture.relativeStructuralPath(shortRoot, target),
      path.win32.join('.relay', 'collab', 'run-result', 'results', 'node-result'),
    );
  } finally {
    realpathSync.native = originalNative;
  }
});

test('windows_structural_records_use_native_canonical_roots', async () => {
  const repo = createRepository();
  try {
    assert.equal(repo.root, realpathSync.native(repo.root));
    const runId = 'run-native-canonical-roots';
    const manager = createCollabWorktreeManager({ controlRoot: repo.root });
    const created = await manager.manager.createWriterWorktree({
      runId,
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
      grantVersion: 1,
    });
    assert.equal(created.ok, true, created.message);
    const { worktree: record } = created;
    assert.equal(record.absolutePath, realpathSync.native(record.absolutePath));
    assert.equal(record.executionRoot, realpathSync.native(repo.root));
    assert.equal(
      record.executionFence.workspaceRoot,
      realpathSync.native(record.absolutePath),
    );
    const { store } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const recovered = await store.recover(runId);
    assert.equal(recovered.state.run.executionRoot, record.executionRoot);
    const lockPath = path.join(repo.root, '.relay', 'collab', '.locks', `${runId}.lock`);
    const identities = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await store.transact(runId, {}, (state) => {
        const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
        assert.equal(lock.pid, process.pid);
        assert.ok(lock.startToken.startsWith(`relay-process-start-v1:${process.platform}:`));
        if (process.platform === 'win32') assert.match(lock.startToken, /:win32:[1-9]\d{16,18}$/);
        identities.push(lock);
        return { state };
      });
    }
    assert.equal(identities[0].startToken, identities[1].startToken);
    assert.notEqual(identities[0].generation, identities[1].generation);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('windows_structural_result_paths_use_native_separators', () => {
  const root = String.raw`C:\Users\runneradmin\AppData\Local\Temp\relay-runtime`;
  const target = path.win32.join(
    root,
    '.relay',
    'collab',
    'run-result',
    'results',
    'node-result',
  );
  assert.equal(
    windowsStructuralFixture.relativeStructuralPath(root, target),
    path.win32.join('.relay', 'collab', 'run-result', 'results', 'node-result'),
  );
  assert.equal(
    windowsStructuralFixture.relativeStructuralPath(
      '/tmp/relay-runtime',
      '/tmp/relay-runtime/.relay/collab/run-result/results/node-result',
    ),
    '.relay/collab/run-result/results/node-result',
  );
});

test('windows_structural_fixture_uses_posix_fallback_for_synthetic_unix_paths', () => {
  const originalRelative = path.relative;
  const originalPosix = path.posix;
  path.posix = { ...originalPosix };
  path.relative = path.win32.relative;
  try {
    assert.equal(
      windowsStructuralFixture.relativeStructuralPath(
        '/tmp/relay-runtime',
        '/tmp/relay-runtime/.relay/collab/run-result/results/node-result',
      ),
      '.relay/collab/run-result/results/node-result',
    );
  } finally {
    path.relative = originalRelative;
    path.posix = originalPosix;
  }
});

test('node22_loader_fallback_routes_only_boundary_fixture_imports', async () => {
  const worktreesUrl = new URL(
    '../src/engines/collab/worktrees.mjs',
    import.meta.url,
  ).href;
  const executionFenceUrl = new URL(
    '../src/engines/collab/execution-fence.mjs',
    import.meta.url,
  ).href;
  const syntheticFenceUrl = new URL(
    './fixtures/collab/synthetic-execution-fence.mjs',
    import.meta.url,
  ).href;
  const storeUrl = new URL(
    '../src/engines/collab/store.mjs',
    import.meta.url,
  ).href;
  const windowsFsUrl = new URL(
    './fixtures/collab/windows-private-mode-fs-promises.mjs',
    import.meta.url,
  ).href;

  const fence = await boundaryLoader.resolve(
    './execution-fence.mjs',
    { parentURL: worktreesUrl },
    async () => ({ url: executionFenceUrl, shortCircuit: true }),
  );
  assert.equal(fence.url, syntheticFenceUrl);

  const unrelatedParent = await boundaryLoader.resolve(
    './execution-fence.mjs',
    { parentURL: new URL('../src/engines/collab/runtime.mjs', import.meta.url).href },
    async () => ({ url: executionFenceUrl, shortCircuit: true }),
  );
  assert.equal(unrelatedParent.url, executionFenceUrl);

  const privateFs = await boundaryLoader.resolve(
    'node:fs/promises',
    { parentURL: storeUrl },
    async () => ({ url: 'node:fs/promises', shortCircuit: true }),
  );
  assert.equal(
    privateFs.url,
    process.platform === 'win32' ? windowsFsUrl : 'node:fs/promises',
  );
});

const createRepository = () => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), 'relay-collab-boundaries-')),
  );
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'core.quotepath', 'false');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'config', 'core.safecrlf', 'false');
  git(root, 'config', 'core.eol', 'lf');
  mkdirSync(path.join(root, 'src', 'a'), { recursive: true });
  mkdirSync(path.join(root, 'src', 'b'), { recursive: true });
  writeFileSync(path.join(root, 'README.md'), '# fixture\n');
  writeFileSync(path.join(root, 'src', 'a', 'base.txt'), 'base-a\n');
  writeFileSync(path.join(root, 'src', 'b', 'base.txt'), 'base-b\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'fixture baseline');
  return { root, baseSha: git(root, 'rev-parse', 'HEAD') };
};

const withIsolatedGitHome = async (run) => {
  const keys = [
    'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMDATA', 'XDG_CONFIG_HOME',
    'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
    'GNUPGHOME', 'SSH_AUTH_SOCK', 'GPG_AGENT_INFO', 'GPG_TTY',
    'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
    'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
  ];
  const saved = Object.fromEntries(keys.map((key) => [
    key,
    Object.hasOwn(process.env, key) ? process.env[key] : undefined,
  ]));
  const home = mkdtempSync(path.join(tmpdir(), 'relay-isolated-git-home-'));
  try {
    for (const key of keys) delete process.env[key];
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PROGRAMDATA = home;
    process.env.XDG_CONFIG_HOME = path.join(home, '.config');
    const systemConfig = path.join(home, 'system.gitconfig');
    writeFileSync(systemConfig, '');
    process.env.GIT_CONFIG_SYSTEM = systemConfig;
    await run(home);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(home, { recursive: true, force: true });
  }
};

const createRegisteredCaptureWriter = ({
  repo,
  runId,
  nodeId = 'node-a',
  writeScope = ['src/a/**'],
  grantVersion = 1,
}) => {
  const relativeRoot = `.relay/collab/${runId}`;
  const relativeWorkspace = `${relativeRoot}/worktrees/${nodeId}`;
  const workspace = path.join(repo.root, ...relativeWorkspace.split('/'));
  mkdirSync(path.dirname(workspace), { recursive: true });
  git(repo.root, 'worktree', 'add', '--detach', workspace, repo.baseSha);
  const actual = realpathSync.native(workspace);
  const tempRoot = path.join(actual, '.tmp');
  mkdirSync(tempRoot, { recursive: true });
  const record = {
    runId,
    nodeId,
    mode: 'worktree',
    path: relativeWorkspace,
    absolutePath: actual,
    baseSha: repo.baseSha,
    executionRoot: realpathSync.native(repo.root),
    executionBranch: 'main',
    branch: 'detached',
    writeScope,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
    adapterId: 'synthetic',
    executionFence: {
      version: 1,
      verified: true,
      backend: 'sandbox-exec',
      workspaceRoot: actual,
      writeScope,
      tempRoot,
      userId: 'user-1',
      grantVersion,
      network: false,
      networkPolicy: 'denied',
    },
    status: 'active',
    createdAt: new Date().toISOString(),
  };
  writeFileSync(
    path.join(repo.root, ...relativeRoot.split('/'), 'worktrees.json'),
    `${JSON.stringify({ version: 1, runId, worktrees: [record] }, null, 2)}\n`,
  );
  return { record, workspace: actual };
};

const createCaptureLedger = async ({ repo, runId, writers }) => {
  const collabDir = path.join(repo.root, '.relay', 'collab');
  const runDir = path.join(collabDir, runId);
  if (process.platform === 'win32') {
    const { applyWindowsPrivateDirectoryAcl } = await import(
      '../src/engines/collab/windows-security.mjs'
    );
    for (const dir of [collabDir, runDir]) {
      const verdict = await applyWindowsPrivateDirectoryAcl(dir);
      assert.equal(verdict.ok, true, verdict.reason);
    }
  } else {
    chmodSync(collabDir, 0o700);
    chmodSync(runDir, 0o700);
  }
  const store = new CollabStore({ controlRoot: repo.root });
  const participants = writers.map(({ nodeId }) => ({
    participantId: `${nodeId}-participant`,
    adapterId: 'synthetic',
    role: 'worker',
    writeScope: ['src/a/**', 'src/b/**'],
  }));
  const nodes = writers.map(({ nodeId, grantVersion = 1 }, index) => ({
    nodeId,
    participantId: participants[index].participantId,
    role: 'worker',
    nodeRevision: 1,
    grantVersion,
    dependsOn: [],
    inputRefs: [],
    writeScope: ['src/a/**', 'src/b/**'],
    status: 'capturing',
    attempt: 1,
  }));
  const inputSnapshot = (grantVersion = 1) => ({
    planRevision: 1,
    nodeRevision: 1,
    grantVersion,
    dependencyVersions: [],
    messageIds: [],
  });
  const turns = writers.map(({ nodeId, turnId, resultId, grantVersion = 1 }, index) => ({
    turnId,
    nodeId,
    nodeRevision: 1,
    participantId: participants[index].participantId,
    attempt: 1,
    sessionKey: nodeId,
    inputSnapshot: inputSnapshot(grantVersion),
    resultId,
    status: 'capturing',
  }));
  const results = writers.map(({ nodeId, turnId, resultId, grantVersion = 1 }, index) => ({
    resultId,
    runId,
    nodeId,
    nodeRevision: 1,
    participantId: participants[index].participantId,
    attempt: 1,
    turnId,
    inputSnapshot: inputSnapshot(grantVersion),
    body: null,
    status: 'capturing',
  }));
  await store.initializeRun(runId, {
    run: {
      runId,
      controlRoot: repo.root,
      mode: 'worktree',
      baseSha: repo.baseSha,
      executionRoot: realpathSync.native(repo.root),
      executionBranch: 'main',
      initiatorId: 'initiator-1',
      planRevision: 1,
      grantVersion: 1,
      participants,
      nodes,
      turns,
      results,
      messages: [],
      candidates: [],
      status: 'active',
      blocked: null,
    },
  });
  const capabilities = {};
  await store.transact(runId, {}, (state) => {
    for (const { nodeId, turnId } of writers) {
      capabilities[nodeId] = store.mintTurnCaptureCapability(state, turnId);
    }
    return { state, events: [] };
  });
  return { store, capabilities };
};

const constraints = (profile = 'codex', scope = ['src/a/**']) => ({
  version: 1,
  participants: [
    {
      participantId: 'participant-a',
      adapterId: profile,
      role: 'backend',
      writeScope: scope,
    },
  ],
});

const startGrant = ({
  controlRoot,
  profile = 'codex',
  scope = ['src/a/**'],
  expiresAt = 2_000_000_000_000,
} = {}) => {
  const fixed = constraints(profile, scope);
  return {
    userId: 'user-1',
    initiatorId: 'initiator-1',
    controlRoot,
    constraintsDigest: collabConstraintsDigest(fixed),
    constraints: fixed,
    expiresAt,
    generation: 1,
  };
};

const userDecision = (overrides = {}) => ({
  trustedChannel: true,
  actor: { kind: 'user', id: 'user-1', authenticated: true },
  decision: 'allow',
  requestId: 'decision-1',
  ...overrides,
});

const participantRequest = ({
  runId = 'run-1',
  nodeId = 'node-a',
  turnId = 'turn-1',
  grantVersion = 1,
  action,
  writeScope = ['src/a/**'],
  officialRequestId = 'official-permission-1',
  expiresAt = 1_900_000_000_500,
} = {}) => ({
  trustedChannel: true,
  actor: {
    kind: 'participant',
    id: 'participant-a',
    participantId: 'participant-a',
    authenticated: true,
  },
  officialRequestId,
  runId,
  nodeId,
  turnId,
  grantVersion,
  writeScope,
  expiresAt,
  action,
  providerAction: action,
});

const binding = ({
  runId = 'run-1',
  nodeId = 'node-a',
  turnId = 'turn-1',
  grantVersion = 1,
  action,
  writeScope = ['src/a/**'],
} = {}) => ({
  participantId: 'participant-a',
  runId,
  nodeId,
  turnId,
  grantVersion,
  writeScope,
  action,
});

const makeStore = async (repo, {
  profile = 'synthetic',
  scope = ['src/a/**'],
  mode = 'worktree',
  task = 'T088',
  now = () => 1_900_000_000_000,
} = {}) => {
  const grant = startGrant({
    controlRoot: repo.root || repo,
    profile,
    scope,
  });
  const created = await createApprovalStore({
    adapterId: profile,
    startGrant: grant,
    mode,
    task,
    now,
  });
  assert.equal(created.ok, true, created.message);
  return created.store;
};

test('out_of_scope_write_pauses_before_effect', async () => {
  const repo = createRepository();
  const store = await makeStore(repo);
  let effects = 0;
  try {
    const outside = await store.requestApproval(participantRequest({
      action: { kind: 'file_write', path: 'src/b/escape.txt', contentSha256: sha256('escape') },
    }));
    const outsideDecision = await store.authorizeApproval(userDecision({
      approvalId: outside.approval.approvalId,
    }));
    assert.equal(outsideDecision.ok, true, outsideDecision.message);
    const blocked = await store.executeApproval({
      approvalId: outside.approval.approvalId,
      binding: binding({
        action: { kind: 'file_write', path: 'src/b/escape.txt', contentSha256: sha256('escape') },
      }),
      content: 'escape',
      execute: async () => {
        effects += 1;
        writeFileSync(path.join(repo.root, 'src', 'b', 'escape.txt'), 'escape');
      },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'paused');
    assert.equal(blocked.code, 'user_constraint_violation');
    assert.equal(effects, 0);
    assert.equal(existsSync(path.join(repo.root, 'src', 'b', 'escape.txt')), false);

    const outsideRoot = mkdtempSync(path.join(tmpdir(), 'relay-collab-outside-'));
    symlinkSync(outsideRoot, path.join(repo.root, 'src', 'a', 'linked'));
    const linked = await store.requestApproval(participantRequest({
      officialRequestId: 'official-link',
      action: { kind: 'file_write', path: 'src/a/linked/escape.txt', contentSha256: sha256('link') },
    }));
    await store.authorizeApproval(userDecision({ approvalId: linked.approval.approvalId }));
    const linkedBlocked = await store.executeApproval({
      approvalId: linked.approval.approvalId,
      binding: binding({
        action: { kind: 'file_write', path: 'src/a/linked/escape.txt', contentSha256: sha256('link') },
      }),
      content: 'link',
      execute: async () => {
        effects += 1;
      },
    });
    assert.equal(linkedBlocked.ok, false);
    assert.equal(linkedBlocked.status, 'paused');
    assert.match(linkedBlocked.message, /symbolic|symlink|符号链接/i);
    assert.equal(effects, 0);
    assert.equal(existsSync(path.join(outsideRoot, 'escape.txt')), false);

    const hardlinkTarget = path.join(outsideRoot, 'hardlink-target.txt');
    writeFileSync(hardlinkTarget, 'outside-original\n');
    linkSync(hardlinkTarget, path.join(repo.root, 'src', 'a', 'hardlink.txt'));
    const hardlinkAction = {
      kind: 'file_write',
      path: 'src/a/hardlink.txt',
      contentSha256: sha256('outside-overwrite'),
    };
    const hardlink = await store.requestApproval(participantRequest({
      officialRequestId: 'official-hardlink',
      action: hardlinkAction,
    }));
    await store.authorizeApproval(userDecision({ approvalId: hardlink.approval.approvalId }));
    const hardlinkBlocked = await store.executeApproval({
      approvalId: hardlink.approval.approvalId,
      binding: binding({ action: hardlinkAction }),
      content: 'outside-overwrite',
      execute: async () => {
        effects += 1;
      },
    });
    assert.equal(hardlinkBlocked.ok, false);
    assert.equal(hardlinkBlocked.code, 'hardlink_target');
    assert.equal(effects, 0);
    assert.equal(readFileSync(hardlinkTarget, 'utf8'), 'outside-original\n');

    for (const invalidPath of ['.relay/manifest.json', '.git/config', '.env', '.npmrc', '.ssh/id_rsa']) {
      const checked = await validateCollabWrite({
        repositoryRoot: repo.root,
        adapterId: 'codex',
        participantId: 'participant-a',
        role: 'backend',
        participantWriteScope: ['**'],
        nodeWriteScope: ['**'],
        path: invalidPath,
      });
      assert.equal(checked.ok, false, invalidPath);
      assert.equal(checked.status, 'paused', invalidPath);
      assert.match(checked.message, /control|git|secret|credential|write|path/i, invalidPath);
    }
    rmSync(outsideRoot, { recursive: true, force: true });
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('participant_cannot_authorize', async () => {
  const repo = createRepository();
  const store = await makeStore(repo);
  try {
    const action = { kind: 'file_write', path: 'src/a/output.txt', contentSha256: sha256('ok') };
    const requested = await store.requestApproval(participantRequest({ action }));
    const denied = await store.authorizeApproval({
      trustedChannel: true,
      actor: {
        kind: 'participant',
        id: 'participant-a',
        participantId: 'participant-a',
        authenticated: true,
      },
      approvalId: requested.approval.approvalId,
      decision: 'allow',
      requestId: 'participant-self-approval',
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 'unauthorized');
    assert.equal(denied.code, 'unauthorized');

    const unrelatedUser = await store.authorizeApproval(userDecision({
      approvalId: requested.approval.approvalId,
      actor: { kind: 'user', id: 'user-2', authenticated: true },
    }));
    assert.equal(unrelatedUser.ok, false);
    assert.equal(unrelatedUser.status, 'unauthorized');

    const allowed = await store.authorizeApproval(userDecision({
      approvalId: requested.approval.approvalId,
    }));
    assert.equal(allowed.ok, true, allowed.message);

    const secondAction = {
      kind: 'file_write',
      path: 'src/a/output-2.txt',
      contentSha256: sha256('ok-2'),
    };
    const second = await store.requestApproval(participantRequest({
      officialRequestId: 'official-permission-2',
      action: secondAction,
    }));
    const missingRequestId = await store.authorizeApproval(userDecision({
      approvalId: second.approval.approvalId,
      requestId: '',
    }));
    assert.equal(missingRequestId.ok, false);
    assert.equal(missingRequestId.code, 'invalid_request');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('stale_approval_is_rejected_before_execution_and_is_once_only', async () => {
  const repo = createRepository();
  let now = 1_900_000_000_000;
  const store = await makeStore(repo, { now: () => now });
  try {
    const action = { kind: 'file_write', path: 'src/a/output.txt', contentSha256: sha256('ok') };
    const requested = await store.requestApproval(participantRequest({ action }));
    await store.authorizeApproval(userDecision({ approvalId: requested.approval.approvalId }));

    const wrongVersion = await store.executeApproval({
      approvalId: requested.approval.approvalId,
      binding: binding({ action, grantVersion: 2 }),
      execute: async () => assert.fail('changed grant must not execute'),
    });
    assert.equal(wrongVersion.ok, false);
    assert.equal(wrongVersion.status, 'paused');
    assert.equal(wrongVersion.code, 'grant_version_changed');

    const wrongAction = await store.executeApproval({
      approvalId: requested.approval.approvalId,
      binding: binding({
        action: { kind: 'file_write', path: 'src/a/other.txt', contentSha256: sha256('other') },
      }),
      execute: async () => assert.fail('changed action must not execute'),
    });
    assert.equal(wrongAction.ok, false);
    assert.equal(wrongAction.code, 'action_changed');

    now = requested.approval.expiresAt;
    const expired = await store.executeApproval({
      approvalId: requested.approval.approvalId,
      binding: binding({ action }),
      execute: async () => assert.fail('expired approval must not execute'),
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.code, 'approval_expired');

    now = 1_900_000_000_000;
    let effects = 0;
    const freshAction = { kind: 'network', target: 'https://example.invalid', method: 'POST' };
    const fresh = await store.requestApproval(participantRequest({
      officialRequestId: 'official-fresh',
      action: freshAction,
    }));
    await store.authorizeApproval(userDecision({
      approvalId: fresh.approval.approvalId,
      requestId: 'decision-fresh',
      actor: { kind: 'user', id: 'user-1', authenticated: true },
    }));
    const executed = await store.executeApproval({
      approvalId: fresh.approval.approvalId,
      binding: binding({ action: freshAction }),
      execute: async () => {
        effects += 1;
      },
    });
    assert.equal(executed.ok, true, executed.message);
    assert.equal(executed.status, 'executed');
    assert.equal(effects, 1);
    const reused = await store.executeApproval({
      approvalId: fresh.approval.approvalId,
      binding: binding({ action: freshAction }),
      execute: async () => {
        effects += 1;
      },
    });
    assert.equal(reused.ok, false);
    assert.equal(reused.code, 'approval_consumed');
    assert.equal(effects, 1);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_approval_cannot_outlive_start_grant_or_use_wildcard_write_target', async () => {
  const repo = createRepository();
  const store = await makeStore(repo);
  try {
    const tooLong = await store.requestApproval(participantRequest({
      officialRequestId: 'official-too-long',
      expiresAt: 2_000_000_000_001,
      action: { kind: 'file_write', path: 'src/a/output.txt', contentSha256: sha256('long') },
    }));
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.code, 'invalid_request');

    const malformedDigest = await store.requestApproval(participantRequest({
      officialRequestId: 'official-malformed-digest',
      action: {
        kind: 'file_write',
        path: 'src/a/output.txt',
        contentSha256: 'not-a-sha256',
      },
    }));
    assert.equal(malformedDigest.ok, false);
    assert.equal(malformedDigest.code, 'invalid_request');

    const wildcardAction = { kind: 'file_write', path: 'src/a/*.txt', contentSha256: sha256('glob') };
    const wildcard = await store.requestApproval(participantRequest({
      officialRequestId: 'official-wildcard',
      action: wildcardAction,
    }));
    await store.authorizeApproval(userDecision({ approvalId: wildcard.approval.approvalId }));
    let effects = 0;
    const blocked = await store.executeApproval({
      approvalId: wildcard.approval.approvalId,
      binding: binding({ action: wildcardAction }),
      content: 'glob',
      execute: async () => {
        effects += 1;
      },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 'paused');
    assert.match(blocked.message, /concrete|glob|wildcard|路径/i);
    assert.equal(effects, 0);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('p0_profile_limits_fail_closed_until_official_transport_is_verified', async () => {
  assert.equal(executionPolicyForProfile('kimi-code').available, false);
  assert.equal(executionPolicyForProfile('claude-code').available, false);
  assert.equal(executionPolicyForProfile('claude-code-permission-host').available, false);
  assert.equal(executionPolicyForProfile('codex').available, false);
  assert.equal(executionPolicyForProfile('codex').fileWrite, false);

  for (const profile of ['codex', 'kimi-code', 'claude-code']) {
    const repo = createRepository();
    const store = await makeStore(repo, { profile });
    try {
      const action = { kind: 'file_write', path: 'src/a/output.txt', contentSha256: sha256(profile) };
      const requested = await store.requestApproval(participantRequest({
        action,
        officialRequestId: `official-${profile}`,
      }));
      await store.authorizeApproval(userDecision({
        approvalId: requested.approval.approvalId,
      }));
      let effects = 0;
      const blocked = await store.executeApproval({
        approvalId: requested.approval.approvalId,
        binding: binding({ action }),
        execute: async () => {
          effects += 1;
        },
      });
      assert.equal(blocked.ok, false, profile);
      assert.equal(blocked.status, 'capability_unavailable', profile);
      assert.equal(effects, 0, profile);
    } finally {
      rmSync(repo.root, { recursive: true, force: true });
    }
  }
});

test('approval_store_validates_start_grant_against_the_actual_run_mode', async () => {
  const repo = createRepository();
  const fixed = constraints('synthetic', ['src/a/**']);
  fixed.allowedModes = ['worktree'];
  const grant = {
    userId: 'user-1',
    initiatorId: 'initiator-1',
    controlRoot: repo.root,
    constraintsDigest: collabConstraintsDigest(fixed),
    constraints: fixed,
    expiresAt: 2_000_000_000_000,
    generation: 1,
  };
  try {
    const missingMode = await createApprovalStore({
      adapterId: 'synthetic',
      startGrant: grant,
      now: () => 1_900_000_000_000,
    });
    assert.equal(missingMode.ok, false);
    assert.equal(missingMode.code, 'invalid_request');

    const wrongMode = await createApprovalStore({
      adapterId: 'synthetic',
      mode: 'result',
      startGrant: grant,
      now: () => 1_900_000_000_000,
    });
    assert.equal(wrongMode.ok, false);
    assert.equal(wrongMode.code, 'unsupported_mode');

    const missingTask = await createApprovalStore({
      adapterId: 'synthetic',
      mode: 'worktree',
      startGrant: grant,
      now: () => 1_900_000_000_000,
    });
    assert.equal(missingTask.ok, false);
    assert.equal(missingTask.code, 'invalid_request');

    const actualMode = await createApprovalStore({
      adapterId: 'synthetic',
      mode: 'worktree',
      task: 'T088',
      startGrant: grant,
      now: () => 1_900_000_000_000,
    });
    assert.equal(actualMode.ok, true, actualMode.message);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('file_write_requires_current_fence_and_exact_content_before_effect', async (t) => {
  const repo = createRepository();
  const store = await makeStore(repo, { profile: 'synthetic' });
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const made = await manager.manager.createWriterWorktree({
      runId: 'run-sandbox',
      nodeId: 'node-sandbox',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: ['plan'],
      dependencies: ['plan'],
      environment: { node: process.version, suite: 'sandbox' },
      gitInputs: [],
      userId: 'user-1',
      grantVersion: 1,
    });
    assert.equal(made.ok, true, made.message);
    assert.equal(made.worktree.executionFence.verified, true);
    assert.equal(made.worktree.executionFence.userId, 'user-1');
    assert.equal(made.worktree.executionFence.grantVersion, 1);
    const allowed = path.join(made.worktree.path, 'src', 'a', 'fenced-ok.txt');
    const outside = path.join(repo.root, 'outside-sandbox.txt');
    const action = {
      kind: 'file_write',
      path: 'src/a/fenced-ok.txt',
      contentSha256: sha256('allowed\n'),
    };
    const requested = await store.requestApproval(participantRequest({
      runId: 'run-sandbox',
      nodeId: 'node-sandbox',
      turnId: 'turn-sandbox',
      action,
      writeScope: ['src/a/**'],
      officialRequestId: 'official-sandbox',
    }));
    await store.authorizeApproval(userDecision({ approvalId: requested.approval.approvalId }));
    let externalEffects = 0;
    const unsignedBinding = binding({
      runId: 'run-sandbox',
      nodeId: 'node-sandbox',
      turnId: 'turn-sandbox',
      action,
      writeScope: ['src/a/**'],
    });
    const noFence = await store.executeApproval({
      approvalId: requested.approval.approvalId,
      binding: unsignedBinding,
      content: 'allowed\n',
      execute: async () => {
        externalEffects += 1;
        writeFileSync(outside, 'unverified\n');
      },
    });
    assert.equal(noFence.ok, false);
    assert.equal(noFence.status, 'capability_unavailable');
    assert.equal(noFence.code, 'execution_fence_required');
    assert.equal(externalEffects, 0);
    assert.equal(existsSync(outside), false);
    assert.equal(existsSync(allowed), false);
    assert.equal(store.getApproval(requested.approval.approvalId).status, 'authorized');

    const actualFence = await createCollabExecutionFence({
      workspaceRoot: made.worktree.path,
      writeScope: ['src/a/**'],
      tempRoot: made.worktree.executionFence.tempRoot,
      userId: 'user-1',
      grantVersion: 1,
      denyReadRoots: [repo.root],
    });
    if (!actualFence.ok) {
      assert.equal(hasSandbox, false);
      assert.equal(actualFence.status, 'capability_unavailable');
      assert.equal(actualFence.code, 'capability_unavailable');
      assert.match(actualFence.message, /execution fence backend is unavailable/i);
      return;
    }
    assert.equal(hasSandbox, true);
    assert.equal(actualFence.fence.backend, 'sandbox-exec');
    assert.equal(Object.hasOwn(actualFence.fence, 'fixtureOnly'), false);

    let callbackEffects = 0;
    const callbackBlocked = await store.executeApproval({
      approvalId: requested.approval.approvalId,
      binding: {
        ...unsignedBinding,
        executionFence: actualFence.fence,
      },
      content: 'allowed\n',
      execute: async () => {
        callbackEffects += 1;
      },
    });
    assert.equal(callbackBlocked.ok, false);
    assert.equal(callbackBlocked.code, 'external_callback_forbidden');
    assert.equal(callbackEffects, 0);
    assert.equal(store.getApproval(requested.approval.approvalId).status, 'authorized');

    const fencedBinding = {
      ...unsignedBinding,
      executionFence: actualFence.fence,
    };
    const forged = await store.executeApproval({
      approvalId: requested.approval.approvalId,
      binding: { ...fencedBinding, executionFence: new Proxy(actualFence.fence, {}) },
      content: 'allowed\n',
    });
    assert.equal(forged.code, 'execution_fence_required');
    assert.equal(existsSync(allowed), false);
    const changedContent = await store.executeApproval({
      approvalId: requested.approval.approvalId,
      binding: fencedBinding,
      content: 'different bytes\n',
    });
    assert.equal(changedContent.ok, false);
    assert.equal(changedContent.status, 'paused');
    assert.equal(changedContent.code, 'content_hash_mismatch');
    assert.equal(existsSync(allowed), false);
    assert.equal(store.getApproval(requested.approval.approvalId).status, 'authorized');

    // Observe real argv without replacing the factory-owned launch method.
    const children = [];
    const launches = channel('child_process');
    const observe = (event) => children.push(event.process);
    launches.subscribe(observe);
    let executed;
    try {
      executed = await store.executeApproval({
        approvalId: requested.approval.approvalId,
        binding: fencedBinding,
        content: Buffer.from('allowed\n'),
      });
    } finally {
      launches.unsubscribe(observe);
    }
    assert.equal(executed.ok, true, executed.message);
    assert.equal(executed.status, 'executed');
    assert.equal(executed.result.sha256, sha256('allowed\n'));
    assert.equal(Object.hasOwn(executed.result.evidence.termination, 'stdout'), false);
    assert.equal(Object.hasOwn(executed.result.evidence.termination, 'stderr'), false);
    assert.doesNotMatch(JSON.stringify(executed.result.evidence), /allowed\\n/);
    const child = children.find((item) => item.spawnfile === '/usr/bin/sandbox-exec');
    assert.ok(child);
    assert.equal(JSON.stringify(child.spawnargs).includes('allowed\\n'), false);
    assert.equal(
      child.spawnargs.includes(Buffer.from('allowed\n').toString('base64')),
      false,
    );
    assert.equal(readFileSync(allowed, 'utf8'), 'allowed\n');
    assert.equal(existsSync(outside), false);
    assert.equal(store.getApproval(requested.approval.approvalId).status, 'consumed');

    const errorContent = 'benign-error-content\n';
    const errorAction = {
      kind: 'file_write',
      path: 'src/a/error-receipt.txt',
      contentSha256: sha256(errorContent),
    };
    const errorRequest = await store.requestApproval(participantRequest({
      runId: 'run-sandbox',
      nodeId: 'node-sandbox',
      turnId: 'turn-sandbox',
      action: errorAction,
      writeScope: ['src/a/**'],
      officialRequestId: 'official-error-receipt',
    }));
    await store.authorizeApproval(userDecision({
      approvalId: errorRequest.approval.approvalId,
      requestId: 'decision-error-receipt',
    }));
    // The trusted writer must report the child failure without copying stderr.
    writeFileSync(path.join(made.worktree.path, errorAction.path), '', { mode: 0o400 });
    const failed = await store.executeApproval({
      approvalId: errorRequest.approval.approvalId,
      binding: {
        ...binding({
          runId: 'run-sandbox',
          nodeId: 'node-sandbox',
          turnId: 'turn-sandbox',
          action: errorAction,
          writeScope: ['src/a/**'],
        }),
        executionFence: actualFence.fence,
      },
      content: errorContent,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'effect_unknown');
    assert.equal(Object.hasOwn(failed.details.evidence.termination, 'stdout'), false);
    assert.equal(Object.hasOwn(failed.details.evidence.termination, 'stderr'), false);
    assert.doesNotMatch(JSON.stringify(failed.details), /benign-error-content/);
    assert.ok(failed.details.evidence.termination.stderrBytes > 0);
    assert.doesNotMatch(JSON.stringify(failed.details), /EACCES/);
    assert.equal(
      JSON.stringify(failed.details).includes(
        Buffer.from(errorContent).toString('base64'),
      ),
      false,
    );

    const concurrentAction = {
      kind: 'file_write',
      path: 'src/a/concurrent.txt',
      contentSha256: sha256('concurrent-content\n'),
    };
    const concurrent = await store.requestApproval(participantRequest({
      runId: 'run-sandbox',
      nodeId: 'node-sandbox',
      turnId: 'turn-sandbox',
      action: concurrentAction,
      writeScope: ['src/a/**'],
      officialRequestId: 'official-concurrent',
    }));
    await store.authorizeApproval(userDecision({
      approvalId: concurrent.approval.approvalId,
      requestId: 'decision-concurrent',
    }));
    const concurrentBinding = {
      ...binding({
        runId: 'run-sandbox',
        nodeId: 'node-sandbox',
        turnId: 'turn-sandbox',
        action: concurrentAction,
        writeScope: ['src/a/**'],
      }),
      executionFence: actualFence.fence,
    };
    const attempts = await Promise.all([
      store.executeApproval({
        approvalId: concurrent.approval.approvalId,
        binding: concurrentBinding,
        content: 'concurrent-content\n',
      }),
      store.executeApproval({
        approvalId: concurrent.approval.approvalId,
        binding: concurrentBinding,
        content: 'concurrent-content\n',
      }),
    ]);
    assert.equal(attempts.filter((attempt) => attempt.ok).length, 1);
    assert.equal(
      attempts.filter((attempt) => attempt.code === 'approval_consumed').length,
      1,
    );
    assert.equal(
      readFileSync(path.join(made.worktree.path, 'src', 'a', 'concurrent.txt'), 'utf8'),
      'concurrent-content\n',
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_authoritative_approval_is_consumed_before_responder_and_blocks_a_second_session', async () => {
  const repo = createRepository();
  const store = await makeStore(repo, { profile: 'synthetic' });
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const made = await manager.manager.createWriterWorktree({
      runId: 'run-permission',
      nodeId: 'node-permission',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
      userId: 'user-1',
      grantVersion: 1,
    });
    const action = { kind: 'file_write', path: 'src/a/permission.txt' };
    const requested = await store.requestApproval(participantRequest({
      runId: 'run-permission',
      nodeId: 'node-permission',
      turnId: 'turn-permission-store',
      action,
      writeScope: ['src/a/**'],
      officialRequestId: 'official-permission-store',
      expiresAt: 1_900_000_060_000,
    }));
    await store.authorizeApproval(userDecision({ approvalId: requested.approval.approvalId }));
    const responderCalls = [];
    const responderObservedStatuses = [];
    const events = [
      { type: 'session.started', session_id: 'synthetic-permission-store' },
      {
        type: 'permission.request',
        request_id: 'official-permission-store',
        turn_id: 'turn-permission-store',
        grant_version: 1,
        action,
      },
      { type: 'assistant.message', content: 'waiting' },
      { type: 'turn.completed' },
    ];
    const adapter = createSyntheticAdapter({
      binary: '/fixture/synthetic',
      profile: {
        status: 'ready',
        verified: true,
        models: ['fixture-model'],
        supportsEffort: true,
        efforts: ['low'],
      },
      runCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
        stderr: '',
      }),
      permissionResponder: async () => {
        responderCalls.push({});
        responderObservedStatuses.push(store.getApproval(requested.approval.approvalId).status);
        return {
          ok: true,
          events: [
            { type: 'assistant.message', content: 'authorized continuation' },
            { type: 'result', subtype: 'success', result: 'authorized result' },
            { type: 'turn.completed' },
          ],
        };
      },
    });
    const sessionContext = {
      cwd: made.worktree.path,
      participantId: 'participant-a',
      role: 'backend',
      model: 'fixture-model',
      effort: 'low',
      writeScope: ['src/a/**'],
      executionFence: made.worktree.executionFence,
      userId: 'user-1',
      grantVersion: 1,
      permissionApprovals: [requested.approval],
      permissionApprovalConsumer: store.consumePermissionApproval,
    };
    const firstOpened = await adapter.openSession(sessionContext);
    const secondOpened = await adapter.openSession(sessionContext);
    assert.equal(firstOpened.ok, true, firstOpened.message);
    assert.equal(secondOpened.ok, true, secondOpened.message);
    const firstPending = await adapter.startTurn(firstOpened.session, {
      turnId: 'turn-permission-store',
      messages: [{ messageId: 'permission-message', body: 'data only' }],
      inputRefs: [],
    });
    const firstPermission = firstPending.events.find((event) => event.type === 'permission_request');
    const responded = await adapter.respondPermission(firstPermission, {
      decision: 'allow',
      actor: { kind: 'user', id: 'user-1', authenticated: true },
      trustedChannel: true,
      turnId: 'turn-permission-store',
      approvalId: requested.approval.approvalId,
      actionDigest: collabConstraintsDigest(action),
      grantVersion: 1,
      expiresAt: requested.approval.expiresAt,
    });
    assert.equal(responded.ok, true, responded.message);
    assert.deepEqual(responderObservedStatuses, ['consumed']);
    assert.equal(store.getApproval(requested.approval.approvalId).status, 'consumed');
    const secondPending = await adapter.startTurn(secondOpened.session, {
      turnId: 'turn-permission-store',
      messages: [{ messageId: 'permission-message', body: 'data only' }],
      inputRefs: [],
    });
    const secondPermission = secondPending.events.find((event) => event.type === 'permission_request');
    const secondEventsBefore = secondPending.turn.events.length;
    const replay = await adapter.respondPermission(secondPermission, {
      decision: 'allow',
      actor: { kind: 'user', id: 'user-1', authenticated: true },
      trustedChannel: true,
      turnId: 'turn-permission-store',
      approvalId: requested.approval.approvalId,
      actionDigest: collabConstraintsDigest(action),
      grantVersion: 1,
      expiresAt: requested.approval.expiresAt,
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.code, 'approval_consumed');
    assert.equal(responderCalls.length, 1);
    assert.equal(secondPending.turn.events.length, secondEventsBefore);
    assert.equal(secondPending.turn.result, null);
    assert.equal(secondPending.turn.status, 'permission_required');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_concurrent_writer_creation_preserves_every_registry_record', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const common = {
      runId: 'run-concurrent',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      inputRefs: ['plan'],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    };
    const [first, second] = await Promise.all([
      manager.manager.createWriterWorktree({
        ...common,
        nodeId: 'node-a',
        writeScope: ['src/a/**'],
      }),
      manager.manager.createWriterWorktree({
        ...common,
        nodeId: 'node-b',
        writeScope: ['src/b/**'],
      }),
    ]);
    assert.equal(first.ok, true, first.message);
    assert.equal(second.ok, true, second.message);

    const state = JSON.parse(readFileSync(
      path.join(repo.root, '.relay', 'collab', 'run-concurrent', 'worktrees.json'),
      'utf8',
    ));
    assert.deepEqual(
      state.worktrees.map((record) => record.nodeId).sort(),
      ['node-a', 'node-b'],
    );
    assert.equal(existsSync(first.worktree.path), true);
    assert.equal(existsSync(second.worktree.path), true);
    for (const record of state.worktrees) {
      assert.deepEqual(record.inputRefs, ['plan']);
      assert.deepEqual(record.dependencies, []);
      assert.deepEqual(record.environment, { node: process.version });
      assert.match(record.localChangesFingerprint, /^sha256:[0-9a-f]{64}$/);
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_artifact_registration_and_release_are_serialized_without_dangling_owner', async (t) => {
  const repo = createRepository();
  const manager = createCapableArtifactManager({ controlRoot: repo.root });
  try {
    const created = await manager.manager.createWriterWorktree({
      runId: 'run-release-registration',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
    });
    assert.equal(created.ok, true, created.message);
    writeFileSync(path.join(created.worktree.path, 'src', 'a', 'artifact.txt'), 'artifact\n');

    const [artifact, released] = await Promise.all([
      manager.manager.recordArtifact({
        runId: 'run-release-registration',
        nodeId: 'node-a',
        turnId: 'turn-release-registration',
        ref: { kind: 'file', path: 'src/a/artifact.txt' },
        expectedSha256: sha256('artifact\n'),
      }),
      manager.manager.releaseWriterWorktree({
        runId: 'run-release-registration',
        nodeId: 'node-a',
      }),
    ]);
    assert.equal(artifact.ok && released.ok, false, 'release and registration must not both succeed');

    if (!hasAnchoredCapabilityIdentityPrimitives) {
      assert.equal(artifact.ok, false);
      assert.equal(artifact.code, 'artifact_read_capability_unavailable');
      assert.equal(released.ok, false);
      assert.equal(released.status, 'preserved');
      assert.equal(
        existsSync(path.join(
          repo.root,
          '.relay',
          'collab',
          'run-release-registration',
          'artifacts.json',
        )),
        false,
      );
      return;
    }

    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      'run-release-registration',
      'worktrees.json',
    );
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    const record = state.worktrees.find((item) => item.nodeId === 'node-a');
    if (artifact.ok) {
      assert.equal(released.ok, false);
      assert.equal(released.status, 'preserved');
      assert.equal(record.status, 'active');
      assert.equal(existsSync(created.worktree.path), true);
      const verified = await manager.manager.verifyArtifact({
        runId: 'run-release-registration',
        artifactId: artifact.artifact.artifactId,
      });
      assert.equal(verified.ok, true, verified.message);
    } else {
      assert.equal(released.ok, true, released.message);
      assert.equal(record.status, 'released');
      assert.equal(existsSync(created.worktree.path), false);
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_release_finishes_registry_state_after_worktree_removal_crash_window', async (t) => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const created = await manager.manager.createWriterWorktree({
      runId: 'run-release-recovery',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
    });
    assert.equal(created.ok, true, created.message);
    git(repo.root, 'worktree', 'remove', created.worktree.path);

    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      'run-release-recovery',
      'worktrees.json',
    );
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    const record = state.worktrees.find((item) => item.nodeId === 'node-a');
    record.status = 'releasing';
    record.releaseIntent = {
      path: record.path,
      recordedAt: new Date().toISOString(),
    };
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

    const released = await manager.manager.releaseWriterWorktree({
      runId: 'run-release-recovery',
      nodeId: 'node-a',
    });
    assert.equal(released.ok, true, released.message);
    assert.equal(released.status, 'released');
    const recovered = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(recovered.worktrees[0].status, 'released');
    assert.equal(existsSync(created.worktree.path), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_preflight_mutations_happen_before_any_write_and_post_create_failure_rolls_back', async () => {
  const repo = createRepository();
  const wrongBranchManager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const wrongBranch = await wrongBranchManager.manager.createWriterWorktree({
      runId: 'run-preflight',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'not-main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
    });
    assert.equal(wrongBranch.ok, false);
    assert.equal(wrongBranch.code, 'branch_changed');
    assert.equal(existsSync(path.join(repo.root, '.gitignore')), false);
    assert.equal(existsSync(path.join(repo.root, '.relay')), false);

    const protectedScope = await wrongBranchManager.manager.createWriterWorktree({
      runId: 'run-preflight',
      nodeId: 'node-protected',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['.relay/**'],
    });
    assert.equal(protectedScope.ok, false);
    assert.equal(protectedScope.code, 'protected_path');
    assert.equal(existsSync(path.join(repo.root, '.gitignore')), false);
    assert.equal(existsSync(path.join(repo.root, '.relay')), false);

    writeFileSync(path.join(repo.root, '.env'), 'LOCAL_ONLY=1\n');
    const hook = path.join(repo.root, '.git', 'hooks', 'post-checkout');
    const mainRoot = repo.root;
    const shellHookOutput = path.join(mainRoot, 'hook-local.txt').replaceAll('\\', '/');
    writeFileSync(
      hook,
      `#!/bin/sh\nprintf 'hook-local\\n' > ${JSON.stringify(shellHookOutput)}\nprintf 'dirty-created\\n' > worktree-hook-local.txt\n`,
    );
    chmodSync(hook, 0o755);
    const manager = createCollabWorktreeManager({ controlRoot: repo.root });
    const target = path.join(
      repo.root,
      '.relay',
      'collab',
      'run-preflight',
      'worktrees',
      'node-b',
    );
    let injected = false;
    const injector = setInterval(() => {
      if (injected || !existsSync(target)) return;
      injected = true;
      writeFileSync(path.join(repo.root, 'late-user-change.txt'), 'user raced creation\n');
    }, 1);
    const postCreate = await manager.manager.createWriterWorktree({
      runId: 'run-preflight',
      nodeId: 'node-b',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/b/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    }).finally(() => clearInterval(injector));
    assert.equal(postCreate.ok, false);
    assert.equal(postCreate.code, 'user_state_changed');
    assert.equal(injected, true);
    assert.equal(existsSync(target), false);
    assert.equal(readFileSync(path.join(repo.root, '.env'), 'utf8'), 'LOCAL_ONLY=1\n');
    assert.equal(readFileSync(path.join(repo.root, 'late-user-change.txt'), 'utf8'), 'user raced creation\n');
    assert.equal(existsSync(path.join(repo.root, 'hook-local.txt')), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_corrupt_runtime_preflight_has_no_repository_side_effect', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const stateDir = path.join(repo.root, '.relay', 'collab', 'run-corrupt-preflight');
  mkdirSync(stateDir, { recursive: true });
  const statePath = path.join(stateDir, 'worktrees.json');
  writeFileSync(statePath, '{not-json\n');
  try {
    const created = await manager.manager.createWriterWorktree({
      runId: 'run-corrupt-preflight',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
    });
    assert.equal(created.ok, false);
    assert.equal(created.code, 'runtime_state_corrupt');
    assert.equal(existsSync(path.join(repo.root, '.gitignore')), false);
    assert.equal(
      existsSync(path.join(repo.root, '.relay', 'collab', 'run-corrupt-preflight', 'worktrees', 'node-a')),
      false,
    );
    assert.equal(readFileSync(statePath, 'utf8'), '{not-json\n');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_git_artifacts_require_registered_input_and_survive_owner_release', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const gitInputs = [{
      inputRef: 'plan',
      object: repo.baseSha,
      path: 'src/a/base.txt',
    }];
    const first = await manager.manager.createWriterWorktree({
      runId: 'run-git',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: ['plan'],
      dependencies: [],
      environment: { node: process.version },
      gitInputs,
    });
    const second = await manager.manager.createWriterWorktree({
      runId: 'run-git',
      nodeId: 'node-b',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/b/**'],
      inputRefs: ['other'],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(second.ok, true, second.message);

    const recorded = await manager.manager.recordArtifact({
      runId: 'run-git',
      nodeId: 'node-a',
      turnId: 'turn-git',
      ref: { kind: 'git', inputRef: 'plan', path: 'src/a/base.txt' },
    });
    assert.equal(recorded.ok, true, recorded.message);
    assert.equal(recorded.artifact.ref.resolvedCommit, repo.baseSha);
    assert.equal(
      recorded.artifact.ref.resolvedTree,
      git(repo.root, 'rev-parse', `${repo.baseSha}^{tree}`),
    );

    const crossNode = await manager.manager.recordArtifact({
      runId: 'run-git',
      nodeId: 'node-b',
      turnId: 'turn-git',
      ref: { kind: 'git', inputRef: 'plan', path: 'src/a/base.txt' },
    });
    assert.equal(crossNode.ok, false);
    assert.equal(crossNode.code, 'unknown_input_ref');

    const released = await manager.manager.releaseWriterWorktree({
      runId: 'run-git',
      nodeId: 'node-a',
    });
    assert.equal(released.ok, true, released.message);
    assert.equal(existsSync(first.worktree.path), false);

    const verified = await manager.manager.verifyArtifact({
      runId: 'run-git',
      artifactId: recorded.artifact.artifactId,
    });
    assert.equal(verified.ok, true, verified.message);
    assert.equal(verified.actual, sha256('base-a\n'));
    assert.equal(
      git(repo.root, 'rev-parse', `refs/relay/collab/run-git/artifacts/${recorded.artifact.artifactId}`),
      repo.baseSha,
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_node_output_git_artifact_requires_base_descended_current_head_and_survives_release', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const first = await manager.manager.createWriterWorktree({
      runId: 'run-output-git',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    });
    const second = await manager.manager.createWriterWorktree({
      runId: 'run-output-git',
      nodeId: 'node-b',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/b/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(second.ok, true, second.message);

    writeFileSync(path.join(first.worktree.path, 'src', 'a', 'generated.txt'), 'node-a output\n');
    git(first.worktree.path, 'add', 'src/a/generated.txt');
    git(first.worktree.path, 'commit', '-m', 'node-a generated output');
    const outputCommit = git(first.worktree.path, 'rev-parse', 'HEAD');
    assert.notEqual(outputCommit, repo.baseSha);

    const foreignBranch = 'relay-foreign-output-test';
    git(repo.root, 'checkout', '-b', foreignBranch, repo.baseSha);
    writeFileSync(path.join(repo.root, 'src', 'a', 'foreign.txt'), 'foreign output\n');
    git(repo.root, 'add', 'src/a/foreign.txt');
    git(repo.root, 'commit', '-m', 'foreign sibling output');
    const foreignCommit = git(repo.root, 'rev-parse', 'HEAD');
    git(repo.root, 'checkout', 'main');

    const recorded = await manager.manager.recordArtifact({
      runId: 'run-output-git',
      nodeId: 'node-a',
      turnId: 'turn-output',
      ref: {
        kind: 'git',
        source: 'output',
        object: outputCommit,
        path: 'src/a/generated.txt',
      },
    });
    assert.equal(recorded.ok, true, recorded.message);
    assert.equal(recorded.artifact.ref.source, 'output');
    assert.equal(recorded.artifact.ref.resolvedCommit, outputCommit);
    assert.equal(
      recorded.artifact.ref.resolvedTree,
      git(first.worktree.path, 'rev-parse', `${outputCommit}^{tree}`),
    );

    const crossNode = await manager.manager.recordArtifact({
      runId: 'run-output-git',
      nodeId: 'node-b',
      turnId: 'turn-output',
      ref: {
        kind: 'git',
        source: 'output',
        object: outputCommit,
        path: 'src/a/generated.txt',
      },
    });
    assert.equal(crossNode.ok, false);
    assert.equal(crossNode.code, 'unapproved_git_output');

    const siblingObject = await manager.manager.recordArtifact({
      runId: 'run-output-git',
      nodeId: 'node-a',
      turnId: 'turn-output',
      ref: {
        kind: 'git',
        source: 'output',
        object: foreignCommit,
        path: 'src/a/foreign.txt',
      },
    });
    assert.equal(siblingObject.ok, false);
    assert.equal(siblingObject.code, 'unapproved_git_output');

    const released = await manager.manager.releaseWriterWorktree({
      runId: 'run-output-git',
      nodeId: 'node-a',
    });
    assert.equal(released.ok, true, released.message);
    assert.equal(existsSync(first.worktree.path), false);

    const verified = await manager.manager.verifyArtifact({
      runId: 'run-output-git',
      artifactId: recorded.artifact.artifactId,
    });
    assert.equal(verified.ok, true, verified.message);
    assert.equal(verified.actual, sha256('node-a output\n'));
    assert.equal(
      git(repo.root, 'rev-parse', recorded.artifact.ref.durableRef),
      outputCommit,
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput rejects caller-authored turn facts without a store capability', async () => {
  const repo = createRepository();
  try {
    const { workspace } = createRegisteredCaptureWriter({
      repo,
      runId: 'run-capture-forged-capability',
    });
    writeFileSync(path.join(workspace, 'src', 'a', 'forged.txt'), 'forged\n');
    const manager = createCollabWorktreeManager({ controlRoot: repo.root });
    const captured = await manager.manager.captureTurnOutput({
      runId: 'run-capture-forged-capability',
      nodeId: 'node-a',
      turnId: 'turn-forged',
      grantVersion: 1,
      turnStatus: 'completed',
    });
    assert.equal(captured.ok, false);
    assert.equal(captured.code, 'capture_capability_required');
    assert.equal(existsSync(path.join(
      repo.root,
      '.relay',
      'collab',
      'run-capture-forged-capability',
      'artifacts.json',
    )), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput rejects a stale capability before changing the formal Git object database', async () => {
  const repo = createRepository();
  try {
    const runId = 'run-capture-stale-ledger';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    const objects = () => new Set(
      git(repo.root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
        .split('\n')
        .filter(Boolean),
    );
    const before = objects();
    await store.transact(runId, {}, (state) => {
      state.run.nodes[0].nodeRevision = 2;
      return { state, events: [{ type: 'fixture_node_revision_advanced' }] };
    });
    writeFileSync(path.join(workspace, 'src', 'a', 'stale.txt'), 'stale capture\n');

    const captured = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });

    assert.equal(captured.ok, false);
    assert.equal(captured.code, 'stale_turn');
    assert.deepEqual(objects(), before);
    assert.equal(existsSync(path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    )), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput rejects a capability after the committed official result changes', async () => {
  const repo = createRepository();
  try {
    const runId = 'run-capture-stale-result';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    await store.transact(runId, {}, (state) => {
      state.run.results[0].body = {
        outcome: 'propose',
        body: { summary: 'official result' },
      };
      return { state, events: [{ type: 'fixture_official_result_committed' }] };
    });
    let capability;
    await store.transact(runId, {}, (state) => {
      capability = store.mintTurnCaptureCapability(state, 'turn-a');
      return { state, events: [] };
    });
    await store.transact(runId, {}, (state) => {
      state.run.results[0].body = {
        outcome: 'propose',
        body: { summary: 'rewritten by a caller' },
      };
      return { state, events: [{ type: 'fixture_official_result_rewritten' }] };
    });
    writeFileSync(path.join(workspace, 'src', 'a', 'result-stale.txt'), 'stale result\n');

    const captured = await manager.manager.captureTurnOutput({ capability });

    assert.equal(captured.ok, false);
    assert.equal(captured.code, 'stale_turn');
    assert.equal(existsSync(path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    )), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput revalidates the strict run workspace binding before capture', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const executionRoot = realpathSync.native(repo.root);
    const created = await manager.manager.createWriterWorktree({
      runId: 'run-capture-workspace-binding',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      executionRoot,
      executionBranch: 'main',
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
      grantVersion: 1,
    });
    assert.equal(created.ok, true, created.message);
    assert.equal(created.worktree.baseSha, repo.baseSha);
    assert.equal(
      windowsStructuralFixture.sameStructuralPath(
        created.worktree.executionRoot,
        executionRoot,
      ),
      true,
    );
    assert.equal(created.worktree.executionBranch, 'main');
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId: 'run-capture-workspace-binding',
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const captureManager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    await store.transact('run-capture-workspace-binding', {}, (state) => {
      state.run.executionRoot = path.join(repo.root, 'different-execution-root');
      return { state, events: [{ type: 'fixture_execution_root_moved' }] };
    });
    writeFileSync(path.join(created.worktree.path, 'src', 'a', 'workspace.txt'), 'workspace\n');

    const captured = await captureManager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });

    assert.equal(captured.ok, false);
    assert.equal(captured.code, 'stale_turn');
    assert.equal(existsSync(path.join(
      repo.root,
      '.relay',
      'collab',
      'run-capture-workspace-binding',
      'artifacts.json',
    )), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput discards quarantine when the ledger changes during capture', async () => {
  const repo = createRepository();
  try {
    const runId = 'run-capture-revision-race';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    let verifications = 0;
    const captureAuthority = {
      read: store.captureVerifier.read,
      async verify(facts) {
        verifications += 1;
        if (verifications === 1) {
          return { ok: true, status: 'verified', facts };
        }
        return {
          ok: false,
          status: 'paused',
          code: 'stale_turn',
          message: 'node revision changed during capture',
        };
      },
    };
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority,
    });
    const objects = () => new Set(
      git(repo.root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
        .split('\n')
        .filter(Boolean),
    );
    const before = objects();
    writeFileSync(path.join(workspace, 'src', 'a', 'raced.txt'), 'raced\n');

    const captured = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });

    assert.equal(captured.ok, false);
    assert.equal(captured.code, 'stale_turn');
    assert.equal(verifications, 2);
    assert.deepEqual(objects(), before);
    assert.equal(existsSync(path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    )), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput authorization rejection leaves the formal Git object database unchanged', async () => {
  const repo = createRepository();
  try {
    const runId = 'run-capture-quarantine-reject';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    const objects = () => new Set(
      git(repo.root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
        .split('\n')
        .filter(Boolean),
    );
    const before = objects();
    writeFileSync(path.join(workspace, 'src', 'b', 'rejected.txt'), 'quarantine me\n');
    const rejected = await manager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'user_constraint_violation');
    assert.deepEqual(objects(), before);
    assert.equal(existsSync(path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    )), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput rejects non-regular modes found by final NUL tree validation', async () => {
  const repo = createRepository();
  try {
    symlinkSync('README.md', path.join(repo.root, 'src', 'a', 'baseline-link'));
    git(repo.root, 'add', 'src/a/baseline-link');
    git(repo.root, 'commit', '-m', 'baseline symlink');
    repo.baseSha = git(repo.root, 'rev-parse', 'HEAD');
    const runId = 'run-capture-final-tree-mode';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    writeFileSync(path.join(workspace, 'src', 'a', 'regular.txt'), 'regular\n');
    const captured = await manager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(captured.ok, false);
    assert.equal(captured.code, 'invalid_git_tree_entry');
    assert.equal(existsSync(path.join(repo.root, '.relay', 'collab', runId, 'artifacts.json')), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput rejects a baseline gitlink before formal object publication', async () => {
  const repo = createRepository();
  try {
    git(
      repo.root,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${repo.baseSha},vendor-submodule`,
    );
    git(repo.root, 'commit', '-m', 'baseline gitlink');
    repo.baseSha = git(repo.root, 'rev-parse', 'HEAD');
    const runId = 'run-capture-gitlink';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    const objects = () => new Set(
      git(repo.root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
        .split('\n')
        .filter(Boolean),
    );
    const before = objects();
    writeFileSync(path.join(workspace, 'src', 'a', 'regular.txt'), 'regular\n');

    const captured = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });

    assert.equal(captured.ok, false);
    assert.equal(captured.code, 'invalid_git_tree_entry');
    assert.deepEqual(objects(), before);
    assert.equal(existsSync(path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    )), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput pins independent writer trees without touching writer indexes', async (t) => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const common = {
      runId: 'run-capture-tree',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
      grantVersion: 1,
    };
    const first = await manager.manager.createWriterWorktree({
      ...common,
      nodeId: 'node-a',
      writeScope: ['src/a/**'],
    });
    const second = await manager.manager.createWriterWorktree({
      ...common,
      nodeId: 'node-b',
      writeScope: ['src/b/**'],
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(second.ok, true, second.message);

    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId: common.runId,
      writers: [
        { nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' },
        { nodeId: 'node-b', turnId: 'turn-b', resultId: 'result-b' },
      ],
    });
    const captureManager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });

    writeFileSync(path.join(first.worktree.path, 'src', 'a', 'captured.txt'), 'writer-a\n');
    writeFileSync(path.join(second.worktree.path, 'src', 'b', 'captured.txt'), 'writer-b\n');
    const indexPaths = [first, second].map(({ worktree }) =>
      path.resolve(
        worktree.path,
        git(worktree.path, 'rev-parse', '--git-path', 'index'),
      ));
    const indexesBefore = indexPaths.map((indexPath) => sha256(readFileSync(indexPath)));

    const [capturedA, capturedB] = await Promise.all([
      captureManager.manager.captureTurnOutput({ capability: capabilities['node-a'] }),
      captureManager.manager.captureTurnOutput({ capability: capabilities['node-b'] }),
    ]);
    assert.equal(capturedA.ok, true, capturedA.message);
    assert.equal(capturedB.ok, true, capturedB.message);
    assert.match(capturedA.resolvedTree, /^[0-9a-f]{40}$/);
    assert.match(capturedB.resolvedTree, /^[0-9a-f]{40}$/);
    assert.notEqual(capturedA.resolvedTree, capturedB.resolvedTree);
    assert.equal(capturedA.artifact.ref.kind, 'git_tree');
    assert.equal(capturedB.artifact.ref.kind, 'git_tree');
    assert.equal(capturedA.artifact.turnId, 'turn-a');
    assert.equal(capturedB.artifact.turnId, 'turn-b');
    assert.equal(
      git(repo.root, 'show', `${capturedA.resolvedTree}:src/a/captured.txt`),
      'writer-a',
    );
    assert.equal(
      git(repo.root, 'show', `${capturedB.resolvedTree}:src/b/captured.txt`),
      'writer-b',
    );
    assert.deepEqual(
      indexPaths.map((indexPath) => sha256(readFileSync(indexPath))),
      indexesBefore,
    );
    assert.equal(git(first.worktree.path, 'diff', '--cached', '--name-only'), '');
    assert.equal(git(second.worktree.path, 'diff', '--cached', '--name-only'), '');

    const [verifiedA, verifiedB] = await Promise.all([
      manager.manager.verifyArtifact({
        runId: common.runId,
        artifactId: capturedA.artifact.artifactId,
      }),
      manager.manager.verifyArtifact({
        runId: common.runId,
        artifactId: capturedB.artifact.artifactId,
      }),
    ]);
    assert.equal(verifiedA.ok, true, verifiedA.message);
    assert.equal(verifiedB.ok, true, verifiedB.message);
    assert.equal(
      verifiedA.resolvedTree,
      git(
        repo.root,
        'rev-parse',
        `${capturedA.artifact.ref.durableRef}^{tree}`,
      ),
    );
    assert.equal(
      verifiedB.resolvedTree,
      git(
        repo.root,
        'rev-parse',
        `${capturedB.artifact.ref.durableRef}^{tree}`,
      ),
    );

    git(
      repo.root,
      'update-ref',
      capturedA.artifact.ref.durableRef,
      git(repo.root, 'rev-parse', `${repo.baseSha}^{tree}`),
    );
    const tamperedTree = await manager.manager.verifyArtifact({
      runId: common.runId,
      artifactId: capturedA.artifact.artifactId,
    });
    assert.equal(tamperedTree.ok, false);
    assert.equal(tamperedTree.code, 'artifact_tree_mismatch');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('successor_writer_materializes_only_the_accepted_tree_delta', async (t) => {
  const repo = createRepository();
  t.after(() => rmSync(repo.root, { recursive: true, force: true }));
  const runId = 'run-accepted-tree-input';
  const { manager: writerManager } = createCollabWorktreeManager({ controlRoot: repo.root });
  const upstream = await writerManager.createWriterWorktree({
    runId,
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(upstream.ok, true, upstream.message);
  rmSync(path.join(upstream.worktree.path, 'src/a/base.txt'));
  const outputPath = path.join(upstream.worktree.path, 'src/a/output.txt');
  writeFileSync(outputPath, 'accepted output\n');
  chmodSync(outputPath, 0o755);

  const { store, capabilities } = await createCaptureLedger({
    repo,
    runId,
    writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
  });
  const { manager } = createCollabWorktreeManager({
    controlRoot: repo.root,
    captureAuthority: store.captureVerifier,
  });
  const captured = await manager.captureTurnOutput({ capability: capabilities['node-a'] });
  assert.equal(captured.ok, true, captured.message);

  const accepted = {
    nodeId: 'node-a',
    nodeRevision: 1,
    resultId: 'result-a',
    artifactId: captured.artifactId,
    artifactDigest: captured.artifact.sha256,
  };
  await store.transact(runId, {}, (state) => {
    const { nodes, turns, results } = state.run;
    nodes[0].status = 'completed';
    turns[0].status = 'completed';
    turns[0].artifactId = captured.artifactId;
    Object.assign(results[0], {
      status: 'accepted',
      artifactId: captured.artifactId,
      artifactDigest: captured.artifact.sha256,
      artifactIds: [captured.artifactId],
    });
    return { state, events: [] };
  });

  const request = {
    runId,
    nodeId: 'node-b',
    baseSha: repo.baseSha,
    writeScope: ['src/b/**'],
    dependencies: ['node-a'],
    acceptedArtifacts: [accepted],
  };
  const successor = await manager.createWriterWorktree(request);
  assert.equal(successor.ok, true, successor.message);
  const { worktree } = successor;
  assert.equal(worktree.executionFence.fixtureOnly, true);
  const inputRoot = path.join(
    realpathSync.native(repo.root),
    '.relay',
    'collab',
    runId,
    'inputs',
    'node-b',
  );
  const manifestPath = path.join(inputRoot, '.artifacts.json');
  const materialized = path.join(inputRoot, accepted.artifactId, 'src/a/output.txt');
  const deleted = path.join(inputRoot, accepted.artifactId, 'src/a/base.txt');
  assert.equal(worktree.materializedInputs?.root, inputRoot);
  assert.equal(worktree.materializedInputs.manifestPath, manifestPath);
  assert.equal(readFileSync(materialized, 'utf8'), 'accepted output\n');
  assert.equal(existsSync(deleted), false);
  assert.equal(existsSync(path.join(inputRoot, accepted.artifactId, 'README.md')), false);
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, 'utf8')), {
    version: 1,
    artifacts: [{
      ...accepted,
      files: [{
        path: 'src/a/output.txt',
        mode: process.platform === 'win32' ? '100644' : '100755',
      }],
      deletedPaths: ['src/a/base.txt'],
    }],
  });
  assert.equal(readFileSync(path.join(worktree.path, 'src/a/base.txt'), 'utf8'), 'base-a\n');
  assert.equal(existsSync(path.join(worktree.path, 'src/a/output.txt')), false);

  // Later upstream workspace edits cannot change the accepted Git bytes.
  writeFileSync(outputPath, 'later workspace output\n');
  const reused = await manager.createWriterWorktree(request);
  assert.equal(reused.ok, true, reused.message);
  assert.equal(reused.reused, true);
  const unregistered = path.join(inputRoot, 'unregistered.txt');
  writeFileSync(unregistered, 'outside the approved file set\n');
  assert.deepEqual(
    JSON.parse(readFileSync(manifestPath, 'utf8')).artifacts[0].deletedPaths,
    ['src/a/base.txt'],
  );
  const tampered = await manager.createWriterWorktree(request);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'input_snapshot_mismatch');
  assert.equal(readFileSync(unregistered, 'utf8'), 'outside the approved file set\n');
});

test('captureTurnOutput makes retries idempotent and rejects reuse by another turn', async (t) => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const request = {
    runId: 'run-capture-turn',
    nodeId: 'node-a',
    grantVersion: 1,
  };
  try {
    const created = await manager.manager.createWriterWorktree({
      ...request,
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    });
    assert.equal(created.ok, true, created.message);
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId: request.runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const captureManager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    const output = path.join(created.worktree.path, 'src', 'a', 'turn.txt');
    writeFileSync(output, 'turn-a\n');

    const first = await captureManager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(first.ok, true, first.message);
    const retried = await captureManager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(retried.ok, true, retried.message);
    assert.equal(retried.replayed, true);
    assert.equal(retried.artifactId, first.artifactId);

    git(repo.root, 'update-ref', '-d', first.artifact.ref.durableRef);
    const repinned = await captureManager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(repinned.ok, true, repinned.message);
    const verified = await manager.manager.verifyArtifact({
      runId: request.runId,
      artifactId: first.artifactId,
    });
    assert.equal(verified.ok, true, verified.message);
    assert.equal(verified.resolvedTree, first.resolvedTree);

    let capabilityB;
    await store.transact(request.runId, {}, (state) => {
      state.run.turns[0].status = 'superseded';
      state.run.results[0].status = 'invalidated';
      state.run.nodes[0].attempt = 2;
      const inputSnapshot = {
        planRevision: 1,
        nodeRevision: 1,
        grantVersion: 1,
        dependencyVersions: [],
        messageIds: [],
      };
      state.run.turns.push({
        turnId: 'turn-b',
        nodeId: 'node-a',
        nodeRevision: 1,
        participantId: 'node-a-participant',
        attempt: 2,
        inputSnapshot,
        resultId: 'result-b',
        status: 'capturing',
      });
      state.run.results.push({
        resultId: 'result-b',
        runId: request.runId,
        nodeId: 'node-a',
        nodeRevision: 1,
        participantId: 'node-a-participant',
        attempt: 2,
        turnId: 'turn-b',
        inputSnapshot,
        status: 'capturing',
      });
      capabilityB = store.mintTurnCaptureCapability(state, 'turn-b');
      return { state, events: [] };
    });
    const otherTurn = await captureManager.manager.captureTurnOutput({ capability: capabilityB });
    assert.equal(otherTurn.ok, false);
    assert.equal(otherTurn.code, 'turn_output_reused');
    const artifactsPath = path.join(
      repo.root,
      '.relay',
      'collab',
      request.runId,
      'artifacts.json',
    );
    assert.equal(JSON.parse(readFileSync(artifactsPath, 'utf8')).artifacts.length, 1);

    writeFileSync(output, 'turn-b\n');
    const advanced = await captureManager.manager.captureTurnOutput({ capability: capabilityB });
    assert.equal(advanced.ok, true, advanced.message);
    assert.notEqual(advanced.artifactId, first.artifactId);
    assert.equal(advanced.artifact.turnId, 'turn-b');
    assert.equal(advanced.changedPaths.includes('src/a/turn.txt'), true);
    assert.equal(JSON.parse(readFileSync(artifactsPath, 'utf8')).artifacts.length, 2);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput recovers a durable ref intent after the artifact registry is lost', async (t) => {
  const repo = createRepository();
  try {
    const runId = 'run-capture-ref-recovery';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    writeFileSync(path.join(workspace, 'src', 'a', 'recover.txt'), 'recover me\n');
    const first = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(first.recoveredFromRef, false);
    const artifactsPath = path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    );
    const durableRef = first.artifact.ref.durableRef;
    const durableTree = git(repo.root, 'rev-parse', durableRef);
    rmSync(artifactsPath);

    const recovered = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });

    assert.equal(recovered.ok, true, recovered.message);
    assert.equal(recovered.recoveredFromRef, true);
    assert.equal(recovered.artifactId, first.artifactId);
    assert.equal(git(repo.root, 'rev-parse', durableRef), durableTree);
    const restored = JSON.parse(readFileSync(artifactsPath, 'utf8'));
    assert.equal(restored.artifacts.length, 1);
    assert.equal(restored.artifacts[0].artifactId, first.artifactId);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput preserves a conflicting durable ref without registering the artifact', async (t) => {
  const repo = createRepository();
  try {
    const runId = 'run-capture-ref-conflict';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    writeFileSync(path.join(workspace, 'src', 'a', 'conflict.txt'), 'conflict\n');
    const first = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });
    assert.equal(first.ok, true, first.message);
    const artifactsPath = path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    );
    rmSync(artifactsPath);
    const conflictingTree = git(repo.root, 'rev-parse', `${repo.baseSha}^{tree}`);
    git(repo.root, 'update-ref', first.artifact.ref.durableRef, conflictingTree);

    const conflicted = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });

    assert.equal(conflicted.ok, false);
    assert.equal(conflicted.code, 'artifact_ref_conflict');
    assert.equal(
      git(repo.root, 'rev-parse', first.artifact.ref.durableRef),
      conflictingTree,
    );
    assert.equal(existsSync(artifactsPath), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput quarantines ignored hardlinked oversized and foreign-owned outputs', async (t) => {
  const repo = createRepository();
  try {
    writeFileSync(path.join(repo.root, '.gitignore'), 'src/a/ignored.txt\n');
    git(repo.root, 'add', '.gitignore');
    git(repo.root, 'commit', '-m', 'ignore writer scratch output');
    repo.baseSha = git(repo.root, 'rev-parse', 'HEAD');
    const runId = 'run-capture-quarantine-bounds';
    const { workspace } = createRegisteredCaptureWriter({ repo, runId });
    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-a', resultId: 'result-a' }],
    });
    const manager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });
    const objects = () => new Set(
      git(repo.root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
        .split('\n')
        .filter(Boolean),
    );
    const before = objects();

    const ignoredPath = path.join(workspace, 'src', 'a', 'ignored.txt');
    writeFileSync(ignoredPath, 'ignored\n');
    const ignored = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });
    assert.equal(ignored.ok, false);
    assert.equal(ignored.code, 'ignored_output');
    rmSync(ignoredPath);

    const outsideHardlink = path.join(repo.root, 'outside-hardlink');
    const hardlinkPath = path.join(workspace, 'src', 'a', 'hard.txt');
    writeFileSync(outsideHardlink, 'hardlink\n');
    linkSync(outsideHardlink, hardlinkPath);
    const hardlink = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });
    assert.equal(hardlink.ok, false);
    assert.equal(hardlink.code, 'hardlink_target');
    rmSync(hardlinkPath);
    rmSync(outsideHardlink);

    const oversizedPath = path.join(workspace, 'src', 'a', 'oversized.txt');
    writeFileSync(oversizedPath, 'x');
    truncateSync(oversizedPath, (16 * 1024 * 1024) + 1);
    const oversized = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.code, 'capture_file_too_large');
    rmSync(oversizedPath);

    const worktreesPath = path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'worktrees.json',
    );
    const worktrees = JSON.parse(readFileSync(worktreesPath, 'utf8'));
    worktrees.worktrees[0].executionBranch = 'foreign-branch';
    writeFileSync(worktreesPath, `${JSON.stringify(worktrees, null, 2)}\n`);
    writeFileSync(path.join(workspace, 'src', 'a', 'owned.txt'), 'owned\n');
    const foreignOwned = await manager.manager.captureTurnOutput({
      capability: capabilities['node-a'],
    });
    assert.equal(foreignOwned.ok, false);
    assert.equal(foreignOwned.code, 'workspace_binding_changed');

    assert.deepEqual(objects(), before);
    assert.equal(existsSync(path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    )), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('captureTurnOutput publishes nothing for unauthorized, linked, incomplete, or stale turns', async (t) => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const common = {
    runId: 'run-capture-reject',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    inputRefs: [],
    dependencies: [],
    environment: { node: process.version },
    gitInputs: [],
    grantVersion: 1,
  };
  const artifactsPath = path.join(
    repo.root,
    '.relay',
    'collab',
    common.runId,
    'artifacts.json',
  );
  try {
    const first = await manager.manager.createWriterWorktree({
      ...common,
      nodeId: 'node-a',
      writeScope: ['src/a/**'],
    });
    const second = await manager.manager.createWriterWorktree({
      ...common,
      nodeId: 'node-b',
      writeScope: ['src/b/**'],
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(second.ok, true, second.message);

    const { store, capabilities } = await createCaptureLedger({
      repo,
      runId: common.runId,
      writers: [{ nodeId: 'node-a', turnId: 'turn-capture', resultId: 'result-capture' }],
    });
    const captureManager = createCollabWorktreeManager({
      controlRoot: repo.root,
      captureAuthority: store.captureVerifier,
    });

    writeFileSync(path.join(first.worktree.path, 'src', 'b', 'escape.txt'), 'outside scope\n');
    const outsideScope = await captureManager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(outsideScope.ok, false);
    assert.equal(outsideScope.code, 'user_constraint_violation');
    rmSync(path.join(first.worktree.path, 'src', 'b', 'escape.txt'));

    symlinkSync(
      second.worktree.path,
      path.join(first.worktree.path, 'src', 'a', 'node-b'),
      'dir',
    );
    const otherNode = await captureManager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(otherNode.ok, false);
    assert.equal(otherNode.code, 'symlink_escape');
    rmSync(path.join(first.worktree.path, 'src', 'a', 'node-b'));

    writeFileSync(path.join(first.worktree.path, 'src', 'a', '.env'), 'TOKEN=capture\n');
    const protectedPath = await captureManager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(protectedPath.ok, false);
    assert.equal(protectedPath.code, 'protected_path');
    rmSync(path.join(first.worktree.path, 'src', 'a', '.env'));
    assert.equal(existsSync(artifactsPath), false);
    assert.equal(
      git(repo.root, 'for-each-ref', '--format=%(refname)', `refs/relay/collab/${common.runId}`),
      '',
    );

    writeFileSync(path.join(first.worktree.path, 'src', 'a', 'allowed.txt'), 'allowed\n');
    git(first.worktree.path, 'add', 'src/a/allowed.txt');
    git(first.worktree.path, 'commit', '-m', 'tampered writer Git metadata');
    const movedBaseline = await captureManager.manager.captureTurnOutput({ capability: capabilities['node-a'] });
    assert.equal(movedBaseline.ok, false);
    assert.equal(movedBaseline.code, 'worktree_state_mismatch');
    assert.equal(existsSync(artifactsPath), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_run_and_node_ids_cannot_traverse_collaboration_runtime_root', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const store = await makeStore(repo);
  try {
    const invalidWorktree = await manager.manager.createWriterWorktree({
      runId: '..',
      nodeId: 'node-a',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
    });
    assert.equal(invalidWorktree.ok, false);
    assert.equal(invalidWorktree.code, 'invalid_request');

    const invalidApproval = await store.requestApproval(participantRequest({
      runId: '..',
      action: { kind: 'file_write', path: 'src/a/output.txt', contentSha256: sha256('no') },
    }));
    assert.equal(invalidApproval.ok, false);
    assert.equal(invalidApproval.code, 'invalid_request');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('result_mode_uses_isolated_workspace_and_can_register_git_input_hash', async () => {
  const repo = createRepository();
  const manager = createCapableArtifactManager({ controlRoot: repo.root });
  try {
    const resultSpace = await manager.manager.createResultWorkspace({
      runId: 'run-result',
      nodeId: 'node-result',
      writeScope: ['**'],
      inputRefs: ['plan'],
      dependencies: ['audit'],
      environment: { node: process.version },
      gitInputs: [{
        inputRef: 'plan',
        object: repo.baseSha,
        path: 'README.md',
      }],
    });
    assert.equal(resultSpace.ok, true, resultSpace.message);
    assert.equal(
      windowsStructuralFixture.relativeStructuralPath(
        repo.root,
        resultSpace.workspace.path,
      ),
      path.join('.relay', 'collab', 'run-result', 'results', 'node-result'),
    );
    assert.deepEqual(resultSpace.workspace.inputRefs, ['plan']);
    assert.deepEqual(resultSpace.workspace.dependencies, ['audit']);
    assert.deepEqual(resultSpace.workspace.environment, { node: process.version });
    writeFileSync(path.join(resultSpace.workspace.path, 'report.json'), '{"status":"ok"}\n');
    const artifact = await manager.manager.recordArtifact({
      runId: 'run-result',
      nodeId: 'node-result',
      turnId: 'turn-result',
      ref: { kind: 'file', path: 'report.json' },
      expectedSha256: sha256('{"status":"ok"}\n'),
    });
    assertFileArtifactSuccessOrCapabilityBlocked(artifact, (recorded) => {
      assert.equal(recorded.artifact.sha256, sha256('{"status":"ok"}\n'));
    });

    const gitInput = await manager.manager.recordArtifact({
      runId: 'run-result',
      nodeId: 'node-result',
      turnId: 'turn-result',
      ref: { kind: 'git', inputRef: 'plan', path: 'README.md' },
    });
    assert.equal(gitInput.ok, true, gitInput.message);
    assert.equal(gitInput.artifact.sha256, sha256('# fixture\n'));
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('result_git_inputs_materialize_once_and_later_rounds_keep_the_registered_bytes', async (t) => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const request = {
      runId: 'run-result-snapshot',
      nodeId: 'node-result-snapshot',
      writeScope: ['**'],
      inputRefs: ['plan'],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [{
        inputRef: 'plan',
        object: repo.baseSha,
        path: 'README.md',
      }],
    };
    const first = await manager.manager.createResultWorkspace(request);
    assert.equal(first.ok, true, first.message);
    assert.equal(first.workspace.executionFence.fixtureOnly, true);
    assert.equal(first.workspace.materializedInputs.files.length, 1);
    const materialized = path.join(
      first.workspace.materializedInputs.root,
      'plan',
      'README.md',
    );
    assert.equal(readFileSync(materialized, 'utf8'), '# fixture\n');
    assert.equal(first.workspace.materializedInputs.files[0].sha256, sha256('# fixture\n'));

    writeFileSync(path.join(repo.root, 'README.md'), '# uncommitted replacement\n');
    const second = await manager.manager.createResultWorkspace(request);
    assert.equal(second.ok, true, second.message);
    assert.equal(second.reused, true);
    assert.equal(readFileSync(materialized, 'utf8'), '# fixture\n');

    const unregistered = path.join(repo.root, 'README.md');
    const insideSnapshotUnregistered = path.join(
      second.workspace.materializedInputs.root,
      'plan',
      'unregistered.txt',
    );
    writeFileSync(insideSnapshotUnregistered, 'unexpected\n');
    assert.equal(readFileSync(materialized, 'utf8'), '# fixture\n');
    assert.equal(existsSync(unregistered), true);
    assert.equal(readFileSync(insideSnapshotUnregistered, 'utf8'), 'unexpected\n');

    const rejected = await manager.manager.createResultWorkspace(request);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'runtime_state_corrupt');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('result_workspace_reuse_accepts_reordered_equivalent_write_scope', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const baseRequest = {
    runId: 'run-result-reordered-scope',
    nodeId: 'node-result-reordered-scope',
    baseSha: repo.baseSha,
    inputRefs: [],
    dependencies: [],
    environment: {},
    gitInputs: [],
  };
  try {
    const first = await manager.manager.createResultWorkspace({
      ...baseRequest,
      writeScope: ['src/**', 'docs/**'],
    });
    assert.equal(first.ok, true, first.message);

    const reused = await manager.manager.createResultWorkspace({
      ...baseRequest,
      writeScope: ['docs/**', 'src/**'],
    });
    assert.equal(reused.ok, true, reused.message);
    assert.equal(reused.reused, true);
    git(repo.root, 'commit', '--allow-empty', '-m', 'advance result base');
    for (const baseSha of [undefined, git(repo.root, 'rev-parse', 'HEAD').trim()]) {
      const changed = await manager.manager.createResultWorkspace({
        ...baseRequest, baseSha, writeScope: ['docs/**', 'src/**'],
      });
      assert.equal(changed.code, 'base_changed', JSON.stringify(changed));
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('writer_workspace_reuse_adopts_precanonical_write_scope_order', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const request = {
    runId: 'run-writer-legacy-scope-order',
    nodeId: 'node-writer-legacy-scope-order',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/**', 'docs/**'],
  };
  try {
    const created = await manager.manager.createWriterWorktree(request);
    assert.equal(created.ok, true, created.message);
    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      request.runId,
      'worktrees.json',
    );
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.worktrees[0].writeScope = ['src/**', 'docs/**'];
    state.worktrees[0].executionFence.writeScope = ['src/**', 'docs/**'];
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

    const reused = await manager.manager.createWriterWorktree(request);
    assert.equal(reused.ok, true, reused.message);
    assert.equal(reused.reused, true);
    assert.deepEqual(reused.worktree.writeScope, ['docs/**', 'src/**']);
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')).worktrees[0];
    assert.deepEqual(persisted.writeScope, ['docs/**', 'src/**']);
    assert.deepEqual(
      persisted.executionFence.writeScope,
      ['docs/**', 'src/**'],
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('writer_legacy_scope_adoption_fails_closed_on_state_cas_conflict', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const request = {
    runId: 'run-writer-legacy-scope-cas',
    nodeId: 'node-writer-legacy-scope-cas',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/**', 'docs/**'],
  };
  try {
    const created = await manager.manager.createWriterWorktree(request);
    assert.equal(created.ok, true, created.message);
    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      request.runId,
      'worktrees.json',
    );
    const legacy = JSON.parse(readFileSync(statePath, 'utf8'));
    legacy.worktrees[0].writeScope = ['src/**', 'docs/**'];
    legacy.worktrees[0].executionFence.writeScope = ['src/**', 'docs/**'];
    writeFileSync(statePath, `${JSON.stringify(legacy, null, 2)}\n`);

    setSyntheticExecutionFenceHook(() => {
      const concurrent = JSON.parse(readFileSync(statePath, 'utf8'));
      concurrent.concurrentWriter = 'preserved';
      writeFileSync(statePath, `${JSON.stringify(concurrent, null, 2)}\n`);
    });
    const conflicted = await manager.manager.createWriterWorktree(request);
    setSyntheticExecutionFenceHook(null);

    assert.equal(conflicted.ok, false, JSON.stringify(conflicted));
    assert.equal(conflicted.code, 'worktree_state_write_failed');
    const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(persisted.concurrentWriter, 'preserved');
    assert.deepEqual(
      persisted.worktrees[0].writeScope,
      ['src/**', 'docs/**'],
      'the losing writer must not overwrite the concurrent state',
    );
  } finally {
    setSyntheticExecutionFenceHook(null);
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('result_git_input_crash_after_materialize_is_adopted_only_when_complete', async (t) => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const request = {
    runId: 'run-result-crash-window',
    nodeId: 'node-result-crash-window',
    writeScope: ['**'],
    inputRefs: ['plan'],
    dependencies: [],
    environment: { node: process.version },
    gitInputs: [{
      inputRef: 'plan',
      object: repo.baseSha,
      path: 'README.md',
    }],
  };
  try {
    const first = await manager.manager.createResultWorkspace(request);
    assert.equal(first.ok, true, first.message);
    const inputRoot = first.workspace.materializedInputs.root;
    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      request.runId,
      'worktrees.json',
    );
    rmSync(statePath, { force: true });
    rmSync(first.workspace.path, { recursive: true, force: true });

    const recovered = await manager.manager.createResultWorkspace(request);
    assert.equal(recovered.ok, true, recovered.message);
    assert.equal(
      readFileSync(path.join(inputRoot, 'plan', 'README.md'), 'utf8'),
      '# fixture\n',
    );
    assert.equal(
      JSON.parse(readFileSync(statePath, 'utf8')).worktrees[0].status,
      'active',
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('result_git_input_unknown_or_incomplete_prestate_is_preserved_and_rejected', async (t) => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const request = {
    runId: 'run-result-unknown-input',
    nodeId: 'node-result-unknown-input',
    writeScope: ['**'],
    inputRefs: ['plan'],
    dependencies: [],
    environment: { node: process.version },
    gitInputs: [{
      inputRef: 'plan',
      object: repo.baseSha,
      path: 'README.md',
    }],
  };
  try {
    const first = await manager.manager.createResultWorkspace(request);
    assert.equal(first.ok, true, first.message);
    const inputRoot = first.workspace.materializedInputs.root;
    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      request.runId,
      'worktrees.json',
    );
    rmSync(statePath, { force: true });
    rmSync(first.workspace.path, { recursive: true, force: true });

    const registeredFile = path.join(inputRoot, 'plan', 'README.md');
    rmSync(registeredFile, { force: true });
    const incomplete = await manager.manager.createResultWorkspace(request);
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.code, 'input_snapshot_mismatch');
    assert.equal(existsSync(inputRoot), true);
    assert.equal(existsSync(registeredFile), false);

    writeFileSync(registeredFile, '# fixture\n', { mode: 0o400 });
    writeFileSync(path.join(inputRoot, 'plan', 'unregistered.txt'), 'unknown\n');

    const rejected = await manager.manager.createResultWorkspace(request);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'input_snapshot_mismatch');
    assert.equal(existsSync(inputRoot), true);
    assert.equal(readFileSync(path.join(inputRoot, 'plan', 'unregistered.txt'), 'utf8'), 'unknown\n');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('result_git_directory_inputs_materialize_all_regular_files', async (t) => {
  const repo = createRepository();
  const bundleRoot = path.join(repo.root, 'fixtures', 'bundle');
  mkdirSync(bundleRoot, { recursive: true });
  for (let index = 0; index < 12; index += 1) {
    writeFileSync(
      path.join(bundleRoot, `input-${String(index).padStart(2, '0')}.txt`),
      `fixture-${index}\n`,
    );
  }
  git(repo.root, 'add', 'fixtures/bundle');
  git(repo.root, 'commit', '-m', 'fixture directory input');
  const object = git(repo.root, 'rev-parse', 'HEAD');
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const workspace = await manager.manager.createResultWorkspace({
      runId: 'run-result-directory',
      nodeId: 'node-result-directory',
      writeScope: ['**'],
      inputRefs: ['bundle'],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [{
        inputRef: 'bundle',
        object,
        path: 'fixtures/bundle',
      }],
    });
    assert.equal(workspace.ok, true, workspace.message);
    assert.equal(workspace.workspace.materializedInputs.files.length, 12);
    assert.equal(
      readFileSync(
        path.join(
          workspace.workspace.materializedInputs.root,
          'bundle',
          'fixtures',
          'bundle',
          'input-11.txt',
        ),
        'utf8',
      ),
      'fixture-11\n',
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('result_git_recovery_reuses_fixed_entries_without_per_file_git_spawns', async () => {
  const repo = createRepository();
  const bundleRoot = path.join(repo.root, 'fixtures', 'bundle');
  mkdirSync(bundleRoot, { recursive: true });
  for (let index = 0; index < 12; index += 1) {
    writeFileSync(path.join(bundleRoot, `file-${index}.txt`), `entry-${index}\n`);
  }
  git(repo.root, 'add', 'fixtures/bundle');
  git(repo.root, 'commit', '-m', 'fixture bounded directory recovery');
  const object = git(repo.root, 'rev-parse', 'HEAD');
  const request = {
    runId: 'run-result-git-spawns',
    nodeId: 'node-result-git-spawns',
    writeScope: ['**'],
    inputRefs: ['bundle'],
    dependencies: [],
    environment: { node: process.version },
    gitInputs: [{
      inputRef: 'bundle',
      object,
      path: 'fixtures/bundle',
    }],
  };
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const traceRoot = mkdtempSync(path.join(tmpdir(), 'relay-git-trace-'));
  const recoveryTrace = path.join(traceRoot, 'recovery.jsonl');
  const reuseTrace = path.join(traceRoot, 'reuse.jsonl');
  const hadTrace = Object.hasOwn(process.env, 'GIT_TRACE2_EVENT');
  const originalTrace = process.env.GIT_TRACE2_EVENT;
  try {
    const first = await manager.manager.createResultWorkspace(request);
    assert.equal(first.ok, true, first.message);
    rmSync(
      path.join(repo.root, '.relay', 'collab', request.runId, 'worktrees.json'),
      { force: true },
    );
    rmSync(first.workspace.path, { recursive: true, force: true });

    process.env.GIT_TRACE2_EVENT = recoveryTrace;
    const recovered = await manager.manager.createResultWorkspace(request);
    assert.equal(recovered.ok, true, recovered.message);
    const recoveryCommands = readGitTraceCommands(recoveryTrace);
    assert.equal(
      recoveryCommands.filter((line) => line.includes(' ls-tree ')).length,
      1,
    );
    assert.equal(
      recoveryCommands.filter((line) => line.includes(' cat-file --batch')).length,
      1,
    );

    process.env.GIT_TRACE2_EVENT = reuseTrace;
    const reused = await manager.manager.createResultWorkspace(request);
    assert.equal(reused.ok, true, reused.message);
    assert.equal(reused.reused, true);
    const reuseCommands = readGitTraceCommands(reuseTrace);
    assert.equal(reuseCommands.filter((line) => line.includes(' ls-tree ')).length, 0);
    assert.equal(reuseCommands.filter((line) => line.includes(' cat-file --batch')).length, 0);
  } finally {
    if (hadTrace) process.env.GIT_TRACE2_EVENT = originalTrace;
    else delete process.env.GIT_TRACE2_EVENT;
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(traceRoot, { recursive: true, force: true });
  }
});

test('_actual_result_fence_denies_unapproved_reads_or_reports_absent_backend', async () => {
  const repo = createRepository();
  mkdirSync(path.join(repo.root, 'private'), { recursive: true });
  writeFileSync(path.join(repo.root, 'private', 'unapproved.txt'), 'unapproved-secret-data\n');
  const outsideRoot = mkdtempSync(path.join(tmpdir(), 'relay-result-unapproved-outside-'));
  writeFileSync(path.join(outsideRoot, 'secret.txt'), 'outside-secret-data\n');
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const resultSpace = await manager.manager.createResultWorkspace({
      runId: 'run-result-read-fence',
      nodeId: 'node-result-read-fence',
      writeScope: ['**'],
      inputRefs: ['approved-readme'],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [{
        inputRef: 'approved-readme',
        object: repo.baseSha,
        path: 'README.md',
      }],
    });
    assert.equal(resultSpace.ok, true, resultSpace.message);
    assert.equal(resultSpace.workspace.executionFence.fixtureOnly, true);
    const approved = path.join(
      resultSpace.workspace.materializedInputs.root,
      'approved-readme',
      'README.md',
    );
    const unapproved = path.join(repo.root, 'private', 'unapproved.txt');
    const outsideUnapproved = path.join(outsideRoot, 'secret.txt');
    const actualFence = await createCollabExecutionFence({
      workspaceRoot: resultSpace.workspace.path,
      writeScope: ['**'],
      tempRoot: resultSpace.workspace.executionFence.tempRoot,
      denyReadRoots: [repo.root],
      readPaths: resultSpace.workspace.executionFence.readPaths.map((item) => item.path),
      readMode: 'approved-inputs',
    });
    if (!actualFence.ok) {
      assert.equal(hasSandbox, false);
      assert.equal(actualFence.status, 'capability_unavailable');
      assert.equal(actualFence.code, 'capability_unavailable');
      assert.match(actualFence.message, /execution fence backend is unavailable/i);
      return;
    }
    assert.equal(hasSandbox, true);
    const script = [
      "const fs = require('node:fs');",
      "const output = { approved: null, approvedError: null, unapproved: null, unapprovedError: null, outside: null, outsideError: null };",
      "try { output.approved = fs.readFileSync(process.argv[1], 'utf8'); } catch (error) { output.approvedError = error.code; }",
      "try { output.unapproved = fs.readFileSync(process.argv[2], 'utf8'); } catch (error) { output.unapprovedError = error.code; }",
      "try { output.outside = fs.readFileSync(process.argv[3], 'utf8'); } catch (error) { output.outsideError = error.code; }",
      'process.stdout.write(JSON.stringify(output));',
    ].join('');
    const wrapped = actualFence.fence.wrapInvocation({
      binary: process.execPath,
      args: ['-e', script, approved, unapproved, outsideUnapproved],
      cwd: resultSpace.workspace.path,
    });
    const child = spawnSync(wrapped.binary, wrapped.args, {
      cwd: resultSpace.workspace.path,
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const observed = JSON.parse(child.stdout);
    assert.equal(observed.approved, '# fixture\n');
    assert.equal(observed.approvedError, null);
    assert.equal(observed.unapproved, null);
    assert.match(observed.unapprovedError, /^(EPERM|EACCES)$/);
    assert.equal(observed.outside, null);
    assert.match(observed.outsideError, /^(EPERM|EACCES)$/);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('_codex_official_provider_fails_closed_without_a_secure_broker', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const made = await manager.manager.createWriterWorktree({
      runId: 'run-codex-fence',
      nodeId: 'node-codex',
      adapterId: 'codex',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    });
    assert.equal(made.ok, false);
    assert.equal(made.status, 'capability_unavailable');
    assert.match(made.message, /broker|credential|network/i);
    assert.equal(existsSync(path.join(repo.root, '.relay', 'collab', 'run-codex-fence')), false);
    assert.equal(existsSync(path.join(repo.root, '.gitignore')), false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_official_provider_network_requires_a_real_sandbox_external_destination_broker', async (t) => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  try {
    const made = await manager.manager.createWriterWorktree({
      runId: 'run-network-broker-required',
      nodeId: 'node-synthetic',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    });
    assert.equal(made.ok, true, made.message);
    const fence = await createCollabExecutionFence({
      workspaceRoot: made.worktree.path,
      writeScope: ['src/a/**'],
      tempRoot: made.worktree.executionFence.tempRoot,
      denyReadRoots: [repo.root],
      network: true,
      networkPolicy: 'official-provider',
    });
    assert.equal(fence.ok, false);
    assert.equal(fence.status, 'capability_unavailable');
    assert.match(fence.message, /broker|destination|network/i);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_actual_fence_blocks_profile_reads_and_network_or_reports_absent_backend', async () => {
  const repo = createRepository();
  const outsideRoot = mkdtempSync(path.join(tmpdir(), 'relay-fence-credential-outside-'));
  const credentialPath = path.join(outsideRoot, 'auth.json');
  writeFileSync(credentialPath, 'fixture-value-never-logged\n');
  chmodSync(credentialPath, 0o600);
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  let requestCount = 0;
  const server = createServer((request, response) => {
    requestCount += 1;
    request.resume();
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('unexpected');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    const made = await manager.manager.createWriterWorktree({
      runId: 'run-fence-network-denied',
      nodeId: 'node-synthetic',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
      writeScope: ['src/a/**'],
      inputRefs: [],
      dependencies: [],
      environment: { node: process.version },
      gitInputs: [],
    });
    assert.equal(made.ok, true, made.message);
    assert.equal(made.worktree.executionFence.fixtureOnly, true);
    assert.equal(made.worktree.executionFence.networkPolicy, 'denied');
    const actualFence = await createCollabExecutionFence({
      workspaceRoot: made.worktree.path,
      writeScope: ['src/a/**'],
      tempRoot: made.worktree.executionFence.tempRoot,
      denyReadRoots: [repo.root],
    });
    if (!actualFence.ok) {
      assert.equal(hasSandbox, false);
      assert.equal(actualFence.status, 'capability_unavailable');
      assert.equal(actualFence.code, 'capability_unavailable');
      assert.match(actualFence.message, /execution fence backend is unavailable/i);
      return;
    }
    assert.equal(hasSandbox, true);
    const script = `
      const fs = require('node:fs');
      const http = require('node:http');
      const request = (host, port) => new Promise((resolve) => {
        const req = http.request({ host, port, method: 'POST', timeout: 400 }, (response) => {
          response.resume();
          response.on('end', () => resolve('response'));
        });
        req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
        req.on('error', (error) => resolve(error.code || 'NETWORK_ERROR'));
        req.end('fixture');
      });
      (async () => {
        const result = { credentialReadable: false, credentialError: null, loopback: null, privateDestination: null };
        try {
          fs.readFileSync(process.argv[1], 'utf8');
          result.credentialReadable = true;
        } catch (error) {
          result.credentialError = error.code;
        }
        result.loopback = await request('127.0.0.1', ${address.port});
        result.privateDestination = await request('10.255.255.1', 9);
        process.stdout.write(JSON.stringify(result));
      })();
    `;
    const wrapped = actualFence.fence.wrapInvocation({
      binary: process.execPath,
      args: ['-e', script, credentialPath],
      cwd: made.worktree.path,
    });
    const child = await new Promise((resolve) => {
      const processHandle = spawn(wrapped.binary, wrapped.args, {
        cwd: made.worktree.path,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      processHandle.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      processHandle.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      processHandle.on('close', (status) => {
        resolve({ status, stdout, stderr });
      });
    });
    assert.equal(child.status, 0, child.stderr);
    const observed = JSON.parse(child.stdout);
    assert.equal(observed.credentialReadable, false);
    assert.match(observed.credentialError, /^(EPERM|EACCES)$/);
    assert.notEqual(observed.loopback, 'response');
    assert.notEqual(observed.privateDestination, 'response');
    assert.equal(requestCount, 0);
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('_file_artifact_read_cannot_switch_to_an_external_parent_after_realpath', async () => {
  const repo = createRepository();
  const outside = mkdtempSync(path.join(tmpdir(), 'relay-collab-artifact-swap-'));
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const runId = 'run-artifact-parent-swap';
  const created = await manager.manager.createWriterWorktree({
    runId,
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);

  const artifactParent = path.join(created.worktree.path, 'src', 'a');
  const artifactTarget = path.join(artifactParent, 'artifact.txt');
  const savedParent = path.join(created.worktree.path, 'src', 'a-before-swap');
  const safeBytes = 'contained artifact\n';
  const outsideBytes = 'outside secret bytes\n';
  writeFileSync(artifactTarget, safeBytes);
  writeFileSync(path.join(outside, 'artifact.txt'), outsideBytes);

  const preloadPath = path.join(outside, 'inject-artifact-parent-swap.cjs');
  writeFileSync(preloadPath, `
    const fs = require('node:fs');
    const fsPromises = require('node:fs/promises');
    const path = require('node:path');
    const { syncBuiltinESMExports } = require('node:module');
    const originalRealpath = fsPromises.realpath.bind(fsPromises);
    let swapped = false;
    fsPromises.realpath = async function injectedArtifactParentSwap(target, options) {
      const resolved = await originalRealpath(target, options);
      if (!swapped && path.resolve(String(target)) === process.env.RELAY_ARTIFACT_TARGET) {
        swapped = true;
        fs.renameSync(
          process.env.RELAY_ARTIFACT_PARENT,
          process.env.RELAY_ARTIFACT_SAVED_PARENT,
        );
        fs.symlinkSync(
          process.env.RELAY_ARTIFACT_OUTSIDE,
          process.env.RELAY_ARTIFACT_PARENT,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
      return resolved;
    };
    Object.defineProperty(globalThis, '__relayArtifactSwapFired', {
      value: () => swapped,
    });
    syncBuiltinESMExports();
  `, 'utf8');

  const child = spawnSync(process.execPath, [
    '--require',
    preloadPath,
    '--input-type=module',
    '-e',
    `
      import fs from 'node:fs';
      import path from 'node:path';
      const { createCollabWorktreeManager } = await import(
        process.env.RELAY_WORKTREES_URL
      );
      const manager = createCollabWorktreeManager({
        controlRoot: process.env.RELAY_ARTIFACT_CONTROL_ROOT,
      });
      const result = await manager.manager.recordArtifact({
        runId: process.env.RELAY_ARTIFACT_RUN_ID,
        nodeId: 'node-a',
        turnId: 'turn-artifact-parent-swap',
        ref: { kind: 'file', path: 'src/a/artifact.txt' },
      });
      const statePath = path.join(
        process.env.RELAY_ARTIFACT_CONTROL_ROOT,
        '.relay',
        'collab',
        process.env.RELAY_ARTIFACT_RUN_ID,
        'artifacts.json',
      );
      let state = null;
      try {
        state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      } catch {}
      let durableText = null;
      const durablePath = result.ok && result.artifact.durableBytes
        ? path.join(
            process.env.RELAY_ARTIFACT_CONTROL_ROOT,
            ...result.artifact.durableBytes.path.split('/'),
          )
        : null;
      if (durablePath) {
        try {
          durableText = fs.readFileSync(durablePath, 'utf8');
        } catch {}
      }
      process.stdout.write(JSON.stringify({
        result: {
          ok: result.ok,
          status: result.status,
          code: result.code,
          message: result.message,
        },
        state,
        durableText,
        swapFired: globalThis.__relayArtifactSwapFired(),
      }));
    `,
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      RELAY_ARTIFACT_CONTROL_ROOT: repo.root,
      RELAY_ARTIFACT_OUTSIDE: outside,
      RELAY_ARTIFACT_PARENT: artifactParent,
      RELAY_ARTIFACT_RUN_ID: runId,
      RELAY_ARTIFACT_SAVED_PARENT: savedParent,
      RELAY_ARTIFACT_TARGET: artifactTarget,
      RELAY_WORKTREES_URL: WORKTREES_URL,
    },
  });

  try {
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const observed = JSON.parse(child.stdout);
    assert.doesNotMatch(JSON.stringify(observed), /outside secret bytes/);
    assert.equal(observed.swapFired, false);
    assert.notEqual(
      observed.state?.artifacts?.some(
        (artifact) => artifact.sha256 === sha256(outsideBytes),
      ),
      true,
    );
    if (observed.result.ok) {
      assert.equal(observed.durableText, safeBytes);
      assert.equal(observed.state.artifacts.length, 1);
      assert.equal(observed.state.artifacts[0].sha256, sha256(safeBytes));
    } else {
      assert.ok(
        [
          'artifact_identity_changed',
          'artifact_read_capability_unavailable',
          'path_escape',
          'symlink_escape',
        ].includes(observed.result.code),
        JSON.stringify(observed.result),
      );
      assert.equal(observed.state, null);
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('_file_artifact_path_open_substitution_cannot_persist_external_bytes', async () => {
  const repo = createRepository();
  const outside = mkdtempSync(path.join(tmpdir(), 'relay-artifact-open-substitution-'));
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const runId = 'run-artifact-open-substitution';
  const created = await manager.manager.createWriterWorktree({
    runId,
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  const artifactPath = path.join(created.worktree.path, 'src', 'a', 'artifact.txt');
  const externalPath = path.join(outside, 'artifact.txt');
  const safeBytes = 'contained artifact\n';
  const externalBytes = 'external secret bytes\n';
  writeFileSync(artifactPath, safeBytes);
  writeFileSync(externalPath, externalBytes);

  const preloadPath = path.join(outside, 'inject-artifact-open-substitution.cjs');
  writeFileSync(preloadPath, `
    const fsPromises = require('node:fs/promises');
    const path = require('node:path');
    const { syncBuiltinESMExports } = require('node:module');
    const originalOpen = fsPromises.open.bind(fsPromises);
    const originalStat = fsPromises.stat.bind(fsPromises);
    let externalOpens = 0;
    fsPromises.open = async function substitutedArtifactOpen(target, flags, mode) {
      if (path.resolve(String(target)) === process.env.RELAY_ARTIFACT_PATH) {
        externalOpens += 1;
        return originalOpen(process.env.RELAY_ARTIFACT_EXTERNAL, flags, mode);
      }
      return originalOpen(target, flags, mode);
    };
    fsPromises.stat = async function substitutedArtifactStat(target, options) {
      if (path.resolve(String(target)) === process.env.RELAY_ARTIFACT_PATH) {
        return originalStat(process.env.RELAY_ARTIFACT_EXTERNAL, options);
      }
      return originalStat(target, options);
    };
    Object.defineProperty(globalThis, '__relayExternalOpens', {
      value: () => externalOpens,
    });
    syncBuiltinESMExports();
  `, 'utf8');

  const child = spawnSync(process.execPath, [
    '--require',
    preloadPath,
    '--input-type=module',
    '-e',
    `
      import fs from 'node:fs';
      import path from 'node:path';
      const { createCollabWorktreeManager } = await import(
        process.env.RELAY_ARTIFACT_WORKTREES_URL
      );
      const manager = createCollabWorktreeManager({
        controlRoot: process.env.RELAY_ARTIFACT_CONTROL_ROOT,
      });
      const result = await manager.manager.recordArtifact({
        runId: process.env.RELAY_ARTIFACT_RUN_ID,
        nodeId: 'node-a',
        turnId: 'turn-artifact-open-substitution',
        ref: { kind: 'file', path: 'src/a/artifact.txt' },
      });
      const statePath = path.join(
        process.env.RELAY_ARTIFACT_CONTROL_ROOT,
        '.relay',
        'collab',
        process.env.RELAY_ARTIFACT_RUN_ID,
        'artifacts.json',
      );
      let state = null;
      try {
        state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      } catch {}
      let durableText = null;
      const durablePath = result.ok && result.artifact.durableBytes
        ? path.join(
            process.env.RELAY_ARTIFACT_CONTROL_ROOT,
            ...result.artifact.durableBytes.path.split('/'),
          )
        : null;
      if (durablePath) {
        try {
          durableText = fs.readFileSync(durablePath, 'utf8');
        } catch {}
      }
      process.stdout.write(JSON.stringify({
        result: {
          ok: result.ok,
          status: result.status,
          code: result.code,
          message: result.message,
          sha256: result.artifact?.sha256,
        },
        state,
        durableText,
        externalOpens: globalThis.__relayExternalOpens(),
      }));
    `,
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      RELAY_ARTIFACT_CONTROL_ROOT: repo.root,
      RELAY_ARTIFACT_EXTERNAL: externalPath,
      RELAY_ARTIFACT_PATH: artifactPath,
      RELAY_ARTIFACT_RUN_ID: runId,
      RELAY_ARTIFACT_WORKTREES_URL: WORKTREES_URL,
    },
  });

  try {
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const observed = JSON.parse(child.stdout);
    assert.doesNotMatch(JSON.stringify(observed), /external secret bytes/);
    if (observed.result.ok) {
      assert.equal(observed.result.ok, true, JSON.stringify(observed.result));
      assert.equal(observed.durableText, safeBytes);
      assert.equal(observed.externalOpens, 0);
    } else {
      assert.equal(observed.result.ok, false);
      assert.equal(observed.result.code, 'artifact_read_capability_unavailable');
      assert.equal(observed.state, null);
      assert.equal(observed.externalOpens, 0);
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('_legacy_file_verification_cannot_accept_a_substituted_external_object', async () => {
  const repo = createRepository();
  const outside = mkdtempSync(path.join(tmpdir(), 'relay-artifact-verify-substitution-'));
  const manager = createCapableArtifactManager({ controlRoot: repo.root });
  const runId = 'run-artifact-verify-substitution';
  const created = await manager.manager.createWriterWorktree({
    runId,
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  const artifactPath = path.join(created.worktree.path, 'src', 'a', 'artifact.txt');
  const externalPath = path.join(outside, 'artifact.txt');
  const bytes = 'same artifact bytes\n';
  writeFileSync(artifactPath, bytes);
  writeFileSync(externalPath, bytes);
  const recorded = await manager.manager.recordArtifact({
    runId,
    nodeId: 'node-a',
    turnId: 'turn-artifact-verify-substitution',
    ref: { kind: 'file', path: 'src/a/artifact.txt' },
  });

  if (!hasAnchoredCapabilityIdentityPrimitives) {
    assert.equal(recorded.ok, false);
    assert.equal(recorded.code, 'artifact_read_capability_unavailable');
    assert.equal(
      existsSync(path.join(repo.root, '.relay', 'collab', runId, 'artifacts.json')),
      false,
    );
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    return;
  }

  assert.equal(recorded.ok, true, recorded.message);
  const statePath = path.join(
    repo.root,
    '.relay',
    'collab',
    runId,
    'artifacts.json',
  );
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  delete state.artifacts[0].durableBytes;
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  rmSync(artifactPath);

  const preloadPath = path.join(outside, 'inject-artifact-verify-substitution.cjs');
  writeFileSync(preloadPath, `
    const fsPromises = require('node:fs/promises');
    const path = require('node:path');
    const { syncBuiltinESMExports } = require('node:module');
    const originalOpen = fsPromises.open.bind(fsPromises);
    const originalRealpath = fsPromises.realpath.bind(fsPromises);
    const originalStat = fsPromises.stat.bind(fsPromises);
    let externalOpens = 0;
    fsPromises.open = async function substitutedArtifactOpen(target, flags, mode) {
      if (path.resolve(String(target)) === process.env.RELAY_ARTIFACT_PATH) {
        externalOpens += 1;
        return originalOpen(process.env.RELAY_ARTIFACT_EXTERNAL, flags, mode);
      }
      return originalOpen(target, flags, mode);
    };
    fsPromises.realpath = async function substitutedArtifactRealpath(target, options) {
      if (path.resolve(String(target)) === process.env.RELAY_ARTIFACT_PATH) {
        return process.env.RELAY_ARTIFACT_PATH;
      }
      return originalRealpath(target, options);
    };
    fsPromises.stat = async function substitutedArtifactStat(target, options) {
      if (path.resolve(String(target)) === process.env.RELAY_ARTIFACT_PATH) {
        return originalStat(process.env.RELAY_ARTIFACT_EXTERNAL, options);
      }
      return originalStat(target, options);
    };
    Object.defineProperty(globalThis, '__relayExternalOpens', {
      value: () => externalOpens,
    });
    syncBuiltinESMExports();
  `, 'utf8');

  const child = spawnSync(process.execPath, [
    '--require',
    preloadPath,
    '--input-type=module',
    '-e',
    `
      const { createCollabWorktreeManager } = await import(
        process.env.RELAY_ARTIFACT_WORKTREES_URL
      );
      const manager = createCollabWorktreeManager({
        controlRoot: process.env.RELAY_ARTIFACT_CONTROL_ROOT,
      });
      const result = await manager.manager.verifyArtifact({
        runId: process.env.RELAY_ARTIFACT_RUN_ID,
        artifactId: process.env.RELAY_ARTIFACT_ID,
      });
      process.stdout.write(JSON.stringify({
        result: {
          ok: result.ok,
          status: result.status,
          code: result.code,
          message: result.message,
          actual: result.actual,
        },
        externalOpens: globalThis.__relayExternalOpens(),
      }));
    `,
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      RELAY_ARTIFACT_CONTROL_ROOT: repo.root,
      RELAY_ARTIFACT_EXTERNAL: externalPath,
      RELAY_ARTIFACT_ID: recorded.artifact.artifactId,
      RELAY_ARTIFACT_PATH: artifactPath,
      RELAY_ARTIFACT_RUN_ID: runId,
      RELAY_ARTIFACT_WORKTREES_URL: WORKTREES_URL,
    },
  });

  try {
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const observed = JSON.parse(child.stdout);
    assert.equal(observed.externalOpens, 0);
    assert.equal(observed.result.ok, false);
    assert.ok(
      (
        process.platform === 'linux'
          ? ['artifact_not_found', 'artifact_read_capability_unavailable']
          : ['artifact_read_capability_unavailable']
      ).includes(observed.result.code),
      JSON.stringify(observed.result),
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('_durable_verification_uses_the_anchored_open_authority_during_parent_swap', async () => {
  const repo = createRepository();
  const outside = mkdtempSync(path.join(tmpdir(), 'relay-durable-artifact-swap-'));
  const runId = 'run-durable-parent-swap';
  let durableParent = null;
  let durableBasename = null;
  let hookHits = 0;
  const capability = createAnchoredArtifactReadCapability({
    async onOpenFile(authority) {
      if (
        durableParent === null
        || path.dirname(authority.logicalPath) !== durableParent
      ) {
        return;
      }
      hookHits += 1;
      const savedParent = `${durableParent}-before-swap`;
      renameSync(durableParent, savedParent);
      symlinkSync(
        outside,
        durableParent,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      authority.redirectPhysicalParent(savedParent);
    },
  });
  const manager = createCapableArtifactManager({
    controlRoot: repo.root,
    artifactReadCapability: capability,
  });
  const created = await manager.manager.createWriterWorktree({
    runId,
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  const safeBytes = 'durable safe bytes\n';
  writeFileSync(path.join(created.worktree.path, 'src', 'a', 'artifact.txt'), safeBytes);
  const recorded = await manager.manager.recordArtifact({
    runId,
    nodeId: 'node-a',
    turnId: 'turn-durable-parent-swap',
    ref: { kind: 'file', path: 'src/a/artifact.txt' },
  });
  if (!hasAnchoredCapabilityIdentityPrimitives) {
    assert.equal(recorded.ok, false);
    assert.equal(recorded.code, 'artifact_read_capability_unavailable');
    assert.equal(
      existsSync(path.join(repo.root, '.relay', 'collab', runId, 'artifact-bytes')),
      false,
    );
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    return;
  }
  assert.equal(recorded.ok, true, recorded.message);

  const durablePath = path.join(
    repo.root,
    ...recorded.artifact.durableBytes.path.split('/'),
  );
  durableParent = path.dirname(durablePath);
  durableBasename = path.basename(durablePath);
  writeFileSync(path.join(outside, durableBasename), 'outside durable secret\n');

  try {
    const verified = await manager.manager.verifyArtifact({
      runId,
      artifactId: recorded.artifact.artifactId,
    });
    assert.equal(verified.ok, true, verified.message);
    assert.equal(hookHits, 1);
    assert.equal(
      readFileSync(
        path.join(`${durableParent}-before-swap`, durableBasename),
        'utf8',
      ),
      safeBytes,
    );
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('_metadata_only_file_artifact_verification_requires_anchored_capability', async () => {
  const repo = createRepository();
  const manager = createCapableArtifactManager({ controlRoot: repo.root });
  const runId = 'run-metadata-only-artifact';
  const created = await manager.manager.createWriterWorktree({
    runId,
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  try {
    const bytes = 'metadata-only compatible\n';
    writeFileSync(path.join(created.worktree.path, 'src', 'a', 'artifact.txt'), bytes);
    const recorded = await manager.manager.recordArtifact({
      runId,
      nodeId: 'node-a',
      turnId: 'turn-metadata-only',
      ref: { kind: 'file', path: 'src/a/artifact.txt' },
      expectedSha256: sha256(bytes),
    });
    if (!hasAnchoredCapabilityIdentityPrimitives) {
      assert.equal(recorded.ok, false);
      assert.equal(recorded.code, 'artifact_read_capability_unavailable');
      assert.equal(
        existsSync(path.join(repo.root, '.relay', 'collab', runId, 'artifacts.json')),
        false,
      );
      return;
    }
    assert.equal(recorded.ok, true, recorded.message);
    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      runId,
      'artifacts.json',
    );
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    delete state.artifacts[0].durableBytes;
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

    const verified = await manager.manager.verifyArtifact({
      runId,
      artifactId: recorded.artifact.artifactId,
    });
    assert.equal(verified.ok, true, verified.message);
    assert.equal(verified.actual, sha256(bytes));
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_file_artifact_read_without_owner_identity_capability_fails_before_persistence', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const runId = 'run-artifact-capability';
  const created = await manager.manager.createWriterWorktree({
    runId,
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  writeFileSync(path.join(created.worktree.path, 'src', 'a', 'artifact.txt'), 'capability\n');
  try {
    const child = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `
        import fs from 'node:fs';
        import path from 'node:path';
        process.getuid = undefined;
        const { createCollabWorktreeManager } = await import(
          process.env.RELAY_CAPABILITY_WORKTREES_URL
        );
        const manager = createCollabWorktreeManager({
          controlRoot: process.env.RELAY_CAPABILITY_CONTROL_ROOT,
          artifactReadCapability: {
            capability: 'linux_proc_fd_dirfd_open',
            platform: 'linux',
            supported: true,
            unavailableReason: null,
            async ensureAvailable() {
              return { ok: true, status: 'available' };
            },
            async openRoot() {
              throw new Error('must not open without owner identity');
            },
            async openDirectoryAt() {
              throw new Error('must not traverse without owner identity');
            },
            async openFileAt() {
              throw new Error('must not read without owner identity');
            },
            async descriptorPath() {
              throw new Error('must not resolve without owner identity');
            },
          },
        });
        const result = await manager.manager.recordArtifact({
          runId: process.env.RELAY_CAPABILITY_RUN_ID,
          nodeId: 'node-a',
          turnId: 'turn-artifact-capability',
          ref: { kind: 'file', path: 'src/a/artifact.txt' },
        });
        const statePath = path.join(
          process.env.RELAY_CAPABILITY_CONTROL_ROOT,
          '.relay',
          'collab',
          process.env.RELAY_CAPABILITY_RUN_ID,
          'artifacts.json',
        );
        process.stdout.write(JSON.stringify({
          result: {
            ok: result.ok,
            status: result.status,
            code: result.code,
            details: result.details,
          },
          stateExists: fs.existsSync(statePath),
        }));
      `,
    ], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        RELAY_CAPABILITY_CONTROL_ROOT: repo.root,
        RELAY_CAPABILITY_RUN_ID: runId,
        RELAY_CAPABILITY_WORKTREES_URL: WORKTREES_URL,
      },
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const observed = JSON.parse(child.stdout);
    assert.equal(observed.result.ok, false);
    assert.equal(observed.result.status, 'capability_unavailable');
    assert.equal(observed.result.code, 'artifact_read_capability_unavailable');
    assert.equal(observed.result.details.capability, 'linux_proc_fd_dirfd_open');
    assert.ok(observed.result.details.unavailableFields.includes('uid'));
    assert.equal(observed.stateExists, false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_native_linux_proc_fd_artifact_capability_reads_and_verifies_or_fails_closed', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const runId = 'run-native-proc-fd-artifact';
  const created = await manager.manager.createWriterWorktree({
    runId,
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  const bytes = 'native procfd anchored artifact\n';
  const artifactPath = path.join(created.worktree.path, 'src', 'a', 'artifact.txt');
  writeFileSync(artifactPath, bytes);
  const runDir = path.join(repo.root, '.relay', 'collab', runId);
  const statePath = path.join(runDir, 'artifacts.json');
  const durableDir = path.join(runDir, 'artifact-bytes');
  try {
    const recorded = await manager.manager.recordArtifact({
      runId,
      nodeId: 'node-a',
      turnId: 'turn-native-proc-fd',
      ref: { kind: 'file', path: 'src/a/artifact.txt' },
      expectedSha256: sha256(bytes),
    });
    if (process.platform !== 'linux') {
      assert.equal(recorded.ok, false);
      assert.equal(recorded.status, 'capability_unavailable');
      assert.equal(recorded.code, 'artifact_read_capability_unavailable');
      assert.equal(recorded.details?.capability, 'linux_proc_fd_dirfd_open');
      assert.equal(recorded.details?.platform, process.platform);
      assert.equal(recorded.details?.reason, 'linux_proc_fd_dirfd_open_required');
      assert.equal(existsSync(statePath), false);
      assert.equal(existsSync(durableDir), false);
      return;
    }
    assert.equal(recorded.ok, true, recorded.message);
    assert.equal(recorded.artifact.sha256, sha256(bytes));
    assert.ok(recorded.artifact.durableBytes?.path);
    const durablePath = path.join(
      repo.root,
      ...recorded.artifact.durableBytes.path.split('/'),
    );
    assert.equal(readFileSync(durablePath, 'utf8'), bytes);
    const verified = await manager.manager.verifyArtifact({
      runId,
      artifactId: recorded.artifact.artifactId,
    });
    assert.equal(verified.ok, true, verified.message);
    assert.equal(verified.actual, sha256(bytes));

    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    delete state.artifacts[0].durableBytes;
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
    const verifiedMetadataOnly = await manager.manager.verifyArtifact({
      runId,
      artifactId: recorded.artifact.artifactId,
    });
    assert.equal(verifiedMetadataOnly.ok, true, verifiedMetadataOnly.message);
    assert.equal(verifiedMetadataOnly.actual, sha256(bytes));

    const outside = mkdtempSync(path.join(tmpdir(), 'relay-native-proc-fd-outside-'));
    try {
      const outsideBytes = 'outside native procfd secret\n';
      writeFileSync(path.join(outside, 'secret.txt'), outsideBytes);
      rmSync(artifactPath);
      symlinkSync(path.join(outside, 'secret.txt'), artifactPath);
      const escaped = await manager.manager.recordArtifact({
        runId,
        nodeId: 'node-a',
        turnId: 'turn-native-proc-fd-escape',
        ref: { kind: 'file', path: 'src/a/artifact.txt' },
      });
      assert.equal(escaped.ok, false);
      assert.equal(escaped.code, 'symlink_escape', JSON.stringify(escaped));
      const after = JSON.parse(readFileSync(statePath, 'utf8'));
      assert.equal(after.artifacts.length, 1);
      assert.equal(after.artifacts[0].sha256, sha256(bytes));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_artifact_runtime_state_rejects_parent_symlink', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const created = await manager.manager.createWriterWorktree({
    runId: 'run-link-state',
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  const runDir = path.join(repo.root, '.relay', 'collab', 'run-link-state');
  const outside = mkdtempSync(path.join(tmpdir(), 'relay-collab-state-outside-'));
  try {
    renameSync(runDir, path.join(outside, 'moved-run'));
    symlinkSync(path.join(outside, 'moved-run'), runDir);
    writeFileSync(path.join(created.worktree.path, 'artifact.txt'), 'content\n');
    const blocked = await manager.manager.recordArtifact({
      runId: 'run-link-state',
      nodeId: 'node-a',
      turnId: 'turn-link-state',
      ref: { kind: 'file', path: 'artifact.txt' },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'symlink_escape');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('_artifact_runtime_state_corruption_fails_closed', async () => {
  const repo = createRepository();
  const manager = createCapableArtifactManager({ controlRoot: repo.root });
  const created = await manager.manager.createWriterWorktree({
    runId: 'run-corrupt-state',
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  try {
    writeFileSync(path.join(created.worktree.path, 'artifact.txt'), 'content\n');
    writeFileSync(
      path.join(repo.root, '.relay', 'collab', 'run-corrupt-state', 'artifacts.json'),
      '{not-json',
    );
    const blocked = await manager.manager.recordArtifact({
      runId: 'run-corrupt-state',
      nodeId: 'node-a',
      turnId: 'turn-corrupt',
      ref: { kind: 'file', path: 'artifact.txt' },
    });
    if (!hasAnchoredCapabilityIdentityPrimitives) {
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'artifact_read_capability_unavailable');
      assert.equal(
        readFileSync(
          path.join(repo.root, '.relay', 'collab', 'run-corrupt-state', 'artifacts.json'),
          'utf8',
        ),
        '{not-json',
      );
      return;
    }
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'runtime_state_corrupt');

    writeFileSync(
      path.join(repo.root, '.relay', 'collab', 'run-corrupt-state', 'artifacts.json'),
      `${JSON.stringify({ version: 1, runId: 'run-corrupt-state', artifacts: 'invalid' })}\n`,
    );
    const badShape = await manager.manager.recordArtifact({
      runId: 'run-corrupt-state',
      nodeId: 'node-a',
      turnId: 'turn-corrupt',
      ref: { kind: 'file', path: 'artifact.txt' },
    });
    assert.equal(badShape.ok, false);
    assert.equal(badShape.code, 'runtime_state_corrupt');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_worktree_runtime_record_path_tampering_fails_closed', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const created = await manager.manager.createWriterWorktree({
    runId: 'run-path-state',
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  writeFileSync(path.join(created.worktree.path, 'artifact.txt'), 'content\n');
  try {
    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      'run-path-state',
      'worktrees.json',
    );
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.worktrees[0].path = '../../outside-worktree';
    writeFileSync(statePath, `${JSON.stringify(state)}\n`);
    const blocked = await manager.manager.recordArtifact({
      runId: 'run-path-state',
      nodeId: 'node-a',
      turnId: 'turn-path-state',
      ref: { kind: 'file', path: 'artifact.txt' },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'runtime_state_corrupt');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_legacy_provider_network_or_state_root_record_fails_closed', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const created = await manager.manager.createWriterWorktree({
    runId: 'run-legacy-provider-state',
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  });
  assert.equal(created.ok, true, created.message);
  writeFileSync(path.join(created.worktree.path, 'artifact.txt'), 'content\n');
  try {
    const statePath = path.join(
      repo.root,
      '.relay',
      'collab',
      'run-legacy-provider-state',
      'worktrees.json',
    );
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.worktrees[0].adapterId = null;
    state.worktrees[0].executionFence.network = true;
    state.worktrees[0].executionFence.networkPolicy = 'official-provider';
    state.worktrees[0].executionFence.stateRoot = path.join(repo.root, '.relay', 'unsafe-state');
    writeFileSync(statePath, `${JSON.stringify(state)}\n`);
    const blocked = await manager.manager.recordArtifact({
      runId: 'run-legacy-provider-state',
      nodeId: 'node-a',
      turnId: 'turn-legacy-provider',
      ref: { kind: 'file', path: 'artifact.txt' },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'runtime_state_corrupt');
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('_reusing_a_tampered_writer_worktree_is_rejected', async () => {
  const repo = createRepository();
  const manager = createCollabWorktreeManager({ controlRoot: repo.root });
  const request = {
    runId: 'run-reuse',
    nodeId: 'node-a',
    baseSha: repo.baseSha,
    expectedBranch: 'main',
    expectedHead: repo.baseSha,
    writeScope: ['src/a/**'],
  };
  const created = await manager.manager.createWriterWorktree(request);
  assert.equal(created.ok, true, created.message);
  try {
    writeFileSync(path.join(created.worktree.path, 'src', 'a', 'node.txt'), 'node change\n');
    git(created.worktree.path, 'add', 'src/a/node.txt');
    git(created.worktree.path, 'commit', '-m', 'node change');
    const reused = await manager.manager.createWriterWorktree(request);
    assert.equal(reused.ok, false);
    assert.equal(reused.code, 'worktree_state_mismatch');
    const released = await manager.manager.releaseWriterWorktree({
      runId: 'run-reuse',
      nodeId: 'node-a',
    });
    assert.equal(released.ok, true, released.message);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('two_writers_get_distinct_worktrees_and_artifact_hash_is_recomputable', async () => {
  const repo = createRepository();
  writeFileSync(path.join(repo.root, 'user-local-sentinel.txt'), 'keep me\n');
  const manager = createCapableArtifactManager({ controlRoot: repo.root });
  assert.equal(manager.ok, true, manager.message);
  try {
    const common = {
      runId: 'run-1',
      baseSha: repo.baseSha,
      expectedBranch: 'main',
      expectedHead: repo.baseSha,
    };
    const first = await manager.manager.createWriterWorktree({
      ...common,
      nodeId: 'node-a',
      writeScope: ['src/a/**'],
      inputRefs: ['readme'],
      gitInputs: [{
        inputRef: 'readme',
        object: repo.baseSha,
        path: 'README.md',
      }],
    });
    const second = await manager.manager.createWriterWorktree({
      ...common,
      nodeId: 'node-b',
      writeScope: ['src/b/**'],
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(second.ok, true, second.message);
    assert.notEqual(first.worktree.path, second.worktree.path);
    assert.equal(
      git(repo.root, 'check-ignore', '.relay/collab/run-1/worktrees/node-a'),
      '.relay/collab/run-1/worktrees/node-a',
    );
    assert.equal(existsSync(path.join(first.worktree.path, '.git')), true);
    assert.equal(existsSync(path.join(second.worktree.path, '.git')), true);
    assert.equal(git(first.worktree.path, 'rev-parse', 'HEAD'), repo.baseSha);
    assert.equal(git(second.worktree.path, 'rev-parse', 'HEAD'), repo.baseSha);
    assert.equal(readFileSync(path.join(repo.root, 'user-local-sentinel.txt'), 'utf8'), 'keep me\n');

    mkdirSync(path.join(first.worktree.path, 'dist'), { recursive: true });
    writeFileSync(path.join(first.worktree.path, 'dist', 'out.txt'), 'artifact-a\n');
    const expected = sha256('artifact-a\n');
    const recorded = await manager.manager.recordArtifact({
      runId: 'run-1',
      nodeId: 'node-a',
      turnId: 'turn-artifact',
      ref: { kind: 'file', path: 'dist/out.txt' },
      expectedSha256: expected,
    });
    const fileArtifactAvailable = assertFileArtifactSuccessOrCapabilityBlocked(
      recorded,
      (successful) => {
        assert.equal(successful.artifact.runId, 'run-1');
        assert.equal(successful.artifact.turnId, 'turn-artifact');
        assert.deepEqual(
          successful.artifact.ref,
          { kind: 'file', path: 'dist/out.txt' },
        );
        assert.equal(successful.artifact.sha256, expected);
      },
    );
    if (!fileArtifactAvailable) {
      assert.equal(
        existsSync(path.join(repo.root, '.relay', 'collab', 'run-1', 'artifact-bytes')),
        false,
      );
    }

    const gitArtifact = await manager.manager.recordArtifact({
      runId: 'run-1',
      nodeId: 'node-a',
      turnId: 'turn-artifact',
      ref: { kind: 'git', inputRef: 'readme', path: 'README.md' },
    });
    assert.equal(gitArtifact.ok, true, gitArtifact.message);
    assert.equal(gitArtifact.artifact.sha256, sha256('# fixture\n'));

    const crossNode = await manager.manager.recordArtifact({
      runId: 'run-1',
      nodeId: 'node-b',
      turnId: 'turn-artifact',
      ref: { kind: 'file', path: path.join(first.worktree.path, 'dist', 'out.txt') },
    });
    assert.equal(crossNode.ok, false);
    assert.equal(crossNode.code, 'invalid_request');

    if (fileArtifactAvailable) {
      writeFileSync(path.join(first.worktree.path, 'dist', 'out.txt'), 'tampered\n');
      const verified = await manager.manager.verifyArtifact({
        runId: 'run-1',
        artifactId: recorded.artifact.artifactId,
      });
      assert.equal(verified.ok, true, JSON.stringify(verified));
      assert.equal(verified.actual, expected);
      const durablePath = path.join(repo.root, ...verified.artifact.durableBytes.path.split('/'));
      chmodSync(durablePath, 0o600);
      writeFileSync(durablePath, 'durable tampered\n');
      const durableTampered = await manager.manager.verifyArtifact({
        runId: 'run-1',
        artifactId: recorded.artifact.artifactId,
      });
      assert.equal(durableTampered.ok, false);
      assert.equal(durableTampered.code, 'artifact_bytes_mismatch');
    }

    writeFileSync(path.join(second.worktree.path, '.env'), 'TOKEN=local-only\n');
    const preserved = await manager.manager.releaseWriterWorktree({
      runId: 'run-1',
      nodeId: 'node-b',
    });
    assert.equal(preserved.ok, false);
    assert.equal(preserved.status, 'preserved');
    assert.match(preserved.message, /untracked|ignored|dirty|local/i);
    assert.equal(existsSync(second.worktree.path), true);

    if (fileArtifactAvailable) {
      const outside = mkdtempSync(path.join(tmpdir(), 'relay-collab-artifact-outside-'));
      writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
      symlinkSync(path.join(outside, 'secret.txt'), path.join(first.worktree.path, 'linked-secret.txt'));
      const linked = await manager.manager.recordArtifact({
        runId: 'run-1',
        nodeId: 'node-a',
        turnId: 'turn-link',
        ref: { kind: 'file', path: 'linked-secret.txt' },
      });
      assert.equal(linked.ok, false);
      assert.match(linked.message, /symbolic|symlink|符号链接/i);

      const hardTarget = path.join(outside, 'hard-target.txt');
      writeFileSync(hardTarget, 'outside\n');
      linkSync(hardTarget, path.join(first.worktree.path, 'hard-linked.txt'));
      const hardArtifact = await manager.manager.recordArtifact({
        runId: 'run-1',
        nodeId: 'node-a',
        turnId: 'turn-hardlink',
        ref: { kind: 'file', path: 'hard-linked.txt' },
      });
      assert.equal(hardArtifact.ok, false);
      assert.equal(hardArtifact.code, 'hardlink_target');
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test('concrete_write_requires_both_participant_and_node_scope', async () => {
  const repo = createRepository();
  try {
    const check = (participantWriteScope, nodeWriteScope, target = 'src/a/report.txt') =>
      validateCollabWrite({
        repositoryRoot: repo.root,
        adapterId: 'codex',
        participantId: 'worker',
        role: 'backend',
        participantWriteScope,
        nodeWriteScope,
        path: target,
      });
    for (const narrow of [[], ['src/b/**'], undefined]) {
      assert.equal((await check(['src/**'], narrow)).ok, false);
      assert.equal((await check(narrow, ['src/**'])).ok, false);
    }
    assert.equal((await check(['src/**'], ['src/a/**'])).ok, true);
    assert.equal((await check(['src/**'], ['src/a/**'], 'src/ab/report.txt')).ok, false);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

const assertTrustedGitEnvironment = async () => {
  const left = createRepository();
  const right = createRepository();
  const saved = { ...process.env };
  try {
    const indexPath = path.join(mkdtempSync(path.join(tmpdir(), 'relay-trusted-index-')), 'index');
    const objectDirectory = mkdtempSync(path.join(tmpdir(), 'relay-trusted-objects-'));
    Object.assign(process.env, {
      GIT_DIR: path.join(right.root, '.git'),
      GIT_WORK_TREE: right.root,
      GIT_INDEX_FILE: indexPath,
      GIT_OBJECT_DIRECTORY: objectDirectory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(right.root, '.git', 'objects'),
      GIT_COMMON_DIR: path.join(right.root, '.git'),
      GIT_NAMESPACE: 'right',
      GIT_PREFIX: 'src',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: path.join(right.root, 'hooks'),
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=true'",
    });
    const environment = trustedGitEnvironment();
    for (const key of [
      'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
      'GIT_PREFIX', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
      'GIT_CONFIG_PARAMETERS',
    ]) {
      assert.equal(Object.hasOwn(environment, key), false, key);
    }
    const selected = await trustedGitRun(left.root, 'rev-parse', 'HEAD');
    assert.equal(selected.ok, true, selected.stderr);
    assert.equal(selected.stdout.trim(), left.baseSha);
    const internal = trustedGitEnvironment({
      GIT_INDEX_FILE: indexPath,
      GIT_OBJECT_DIRECTORY: objectDirectory,
      GIT_OPTIONAL_LOCKS: '1',
      GIT_NO_REPLACE_OBJECTS: '0',
    });
    assert.equal(internal.GIT_INDEX_FILE, indexPath);
    assert.equal(internal.GIT_OBJECT_DIRECTORY, objectDirectory);
    assert.equal(internal.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(internal.GIT_NO_REPLACE_OBJECTS, '1');

    const rightAfter = await trustedGitRun(right.root, 'status', '--porcelain');
    assert.equal(rightAfter.ok, true, rightAfter.stderr);
    assert.equal(rightAfter.stdout.trim(), '');
    assert.equal(existsSync(indexPath), false);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(saved, key)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    rmSync(left.root, { recursive: true, force: true });
    rmSync(right.root, { recursive: true, force: true });
  }
};

const assertTrustedFilterDiscovery = async () => {
  const repo = createRepository();
  try {
    const configPath = path.join(repo.root, '.git', 'config');
    writeFileSync(configPath, `${readFileSync(configPath, 'utf8')}\n[include]\npath = ${gitConfigPathValue(path.join(repo.root, '.git', 'config'))}\n`);
    await assert.rejects(
      () => disabledFilterArgs(repo.root),
      /config|filter|include|recurs/i,
    );
    const result = await trustedGitRun(repo.root, 'rev-parse', 'HEAD');
    assert.equal(result.ok, false);
    assert.match(`${result.stderr}\n${result.stdout}`, /config|filter|include|recurs/i);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
};
