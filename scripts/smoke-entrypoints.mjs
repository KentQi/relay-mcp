#!/usr/bin/env node
// T105 主模块入口守卫回归：preserve-symlinks-main、标准输入导入、符号链接入口与 Node preset 特殊路径。
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  isPreserveSymlinksOptionValue,
  sanitizedChildEnv,
  sanitizedChildExecArgv,
  stripSymlinkFlagsFromNodeOptions,
} from './fixtures/collab/node-options-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const CLI = path.join(ROOT, 'src', 'cli.mjs');
const NODE = process.execPath;
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'relay-entrypoints-'));
const repoAliases = [];
let pass = 0;
let fail = 0;
let skipped = 0;
let importMissingCounter = 0;

const ok = (condition, label, extra = '') => {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    console.log(`  ✗ FAIL ${label}${extra ? ` — ${String(extra).slice(0, 600)}` : ''}`);
  }
};
const skip = (label) => {
  skipped += 1;
  console.log(`  ↷ SKIP ${label}`);
};

const baseEnv = sanitizedChildEnv();

const run = (args, { cwd = ROOT, env = {}, input, timeout = 120000 } = {}) =>
  spawnSync(NODE, args, {
    cwd,
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
    input,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
const combined = (result) => `${result.stdout || ''}${result.stderr || ''}`;
const parseJson = (value) => {
  try { return JSON.parse(value); } catch { return null; }
};
const makeFileLink = (target, link) => {
  if (process.env.RELAY_TEST_SIMULATE_SYMLINK_UNAVAILABLE === '1') return false;
  try {
    symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) {
      return false;
    }
    throw error;
  }
};
const makeDirLink = (target, link) => {
  if (process.env.RELAY_TEST_SIMULATE_SYMLINK_UNAVAILABLE === '1') return false;
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) {
      return false;
    }
    throw error;
  }
};
const tempPath = (...parts) => path.join(tmpRoot, ...parts);
const parseImportOk = (result) => result.status === 0 && result.stdout.trim() === 'IMPORT_OK';

const checkImportPurity = ({
  label,
  entryPath,
  exportCheck,
  extraArgs = [],
  input,
  aliasPath = null,
  aliasLabel = '符号链接',
}) => {
  const url = pathToFileURL(entryPath).href;
  const code = [
    `const mod = await import(${JSON.stringify(url)});`,
    `if (!(${exportCheck})) { console.error('missing expected export'); process.exit(3); }`,
    "console.log('IMPORT_OK');",
  ].join('\n');
  importMissingCounter += 1;
  const missingPath = tempPath(`missing-import-${importMissingCounter}.mjs`);
  const cases = [
    { name: '标准输入导入', args: ['--input-type=module', '-'], opts: { input: code } },
    { name: '-e 导入无位置参数', args: ['--input-type=module', '-e', code], opts: { input } },
    {
      name: '-e 导入不可解析位置参数',
      args: ['--input-type=module', '-e', code, missingPath, ...extraArgs],
      opts: { input },
    },
    {
      name: '-e 导入真实路径位置参数',
      args: ['--input-type=module', '-e', code, entryPath, ...extraArgs],
      opts: { input },
    },
  ];
  if (aliasPath) {
    cases.push({
      name: `-e 导入${aliasLabel}位置参数`,
      args: ['--input-type=module', '-e', code, aliasPath, ...extraArgs],
      opts: { input },
    });
  }
  for (const item of cases) {
    const result = run(item.args, item.opts);
    ok(parseImportOk(result), `${label} 导入不执行主程序（${item.name}）`, combined(result));
  }
};

try {
  console.log('\n== A. validate-plugin 主模块入口（F1/F2）==');
  const specialAliasDir = tempPath('链接 目录 #1 %20');
  mkdirSync(specialAliasDir, { recursive: true });
  const repoLink = tempPath('repo-link');
  const repoLinked = makeDirLink(ROOT, repoLink);
  if (repoLinked) repoAliases.push(repoLink);
  const invalidPlugin = tempPath('invalid-plugin');
  mkdirSync(invalidPlugin, { recursive: true });
  writeFileSync(
    path.join(invalidPlugin, 'plugin.json'),
    `${JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'Invalid-Name',
    })}\n`,
  );
  const validator = path.join(SCRIPTS, 'validate-plugin.mjs');
  const validatorAlias = tempPath('validate-plugin.mjs');
  const validatorLinked = makeFileLink(validator, validatorAlias);
  {
    const direct = run([validator, invalidPlugin]);
    ok(
      direct.status === 1 && /name 不合规/.test(direct.stdout),
      'validate-plugin 直接调用拒绝无效插件',
      combined(direct),
    );
    const valid = run([validator]);
    ok(
      valid.status === 0 && /plugin\.json: PASS/.test(valid.stdout),
      'validate-plugin 直接调用校验本仓合法插件',
      combined(valid),
    );
    checkImportPurity({
      label: 'validate-plugin',
      entryPath: validator,
      exportCheck: "typeof mod.validatePlugin === 'function'",
      aliasPath: validatorLinked ? validatorAlias : null,
    });
  }
  if (validatorLinked) {
    const symlinked = run([validatorAlias, invalidPlugin]);
    ok(
      symlinked.status === 1 && /name 不合规/.test(symlinked.stdout),
      'validate-plugin 经符号链接拒绝无效插件',
      combined(symlinked),
    );
    const preserved = run(['--preserve-symlinks-main', validatorAlias, invalidPlugin]);
    ok(
      preserved.status === 1 && /name 不合规/.test(preserved.stdout),
      'validate-plugin 经符号链接 + --preserve-symlinks-main 拒绝无效插件',
      combined(preserved),
    );
    const preservedValid = run(['--preserve-symlinks-main', validatorAlias]);
    ok(
      preservedValid.status === 0 && /plugin\.json: PASS/.test(preservedValid.stdout),
      'validate-plugin 经符号链接 + --preserve-symlinks-main 仍正常校验合法插件',
      combined(preservedValid),
    );
    const nodeOptions = run([validatorAlias, invalidPlugin], {
      env: { NODE_OPTIONS: '--preserve-symlinks-main' },
    });
    ok(
      nodeOptions.status === 1 && /name 不合规/.test(nodeOptions.stdout),
      'validate-plugin 经符号链接 + NODE_OPTIONS=--preserve-symlinks-main 拒绝无效插件',
      combined(nodeOptions),
    );
    const specialAlias = path.join(specialAliasDir, 'validate-plugin.mjs');
    if (makeFileLink(validator, specialAlias)) {
      const specialPreserved = run(['--preserve-symlinks-main', specialAlias, invalidPlugin]);
      ok(
        specialPreserved.status === 1 && /name 不合规/.test(specialPreserved.stdout),
        'validate-plugin 经含中文空格 #% 的符号链接路径 + --preserve-symlinks-main 拒绝无效插件',
        combined(specialPreserved),
      );
    } else {
      skip('validate-plugin 特殊字符符号链接入口（本机无符号链接特权）');
    }
  } else {
    skip('validate-plugin 符号链接 / preserve-symlinks-main 入口（本机无符号链接特权）');
  }
  if (repoLinked) {
    const viaDir = path.join(repoLink, 'scripts', 'validate-plugin.mjs');
    const dirPreserved = run(['--preserve-symlinks-main', viaDir, invalidPlugin]);
    ok(
      dirPreserved.status === 1 && /name 不合规/.test(dirPreserved.stdout),
      'validate-plugin 经符号链接父目录 + --preserve-symlinks-main 拒绝无效插件',
      combined(dirPreserved),
    );
  } else {
    skip('validate-plugin 符号链接父目录（本机无符号链接特权）');
  }

  console.log('\n== B. collab-gate-cases 主模块入口（F1/F2）==');
  const gatePath = path.join(SCRIPTS, 'collab-gate-cases.mjs');
  const gateAlias = path.join(SCRIPTS, `.smoke-entry-gate-${process.pid}.mjs`);
  const gateLinked = makeFileLink(gatePath, gateAlias);
  if (gateLinked) repoAliases.push(gateAlias);
  {
    const direct = run([gatePath]);
    ok(
      direct.status === 2 && /usage: node scripts\/collab-gate-cases\.mjs --write/.test(direct.stderr),
      'collab-gate-cases 直接调用缺少 --write 输出 usage 并退出 2',
      combined(direct),
    );
  }
  checkImportPurity({
    label: 'collab-gate-cases',
    entryPath: gatePath,
    exportCheck: "typeof mod.regenerateCaseInventory === 'function'",
    aliasPath: gateLinked ? gateAlias : null,
    aliasLabel: '同目录别名',
  });
  if (gateLinked) {
    // gate 的多文件相对 import 在 --preserve-symlinks-main 下要求符号链接位于同目录/覆盖导入图的祖先目录。
    const aliased = run([gateAlias]);
    ok(
      aliased.status === 2 && /usage: node scripts\/collab-gate-cases\.mjs --write/.test(aliased.stderr),
      'collab-gate-cases 经符号链接输出 usage 并退出 2',
      combined(aliased),
    );
    const preserved = run(['--preserve-symlinks-main', gateAlias]);
    ok(
      preserved.status === 2 && /usage: node scripts\/collab-gate-cases\.mjs --write/.test(preserved.stderr),
      'collab-gate-cases 经同目录符号链接 + --preserve-symlinks-main 输出 usage 并退出 2',
      combined(preserved),
    );
  } else {
    skip('collab-gate-cases 符号链接入口（本机无符号链接特权）');
  }

  console.log('\n== C. 协作宿主 fixture 入口（F1/R3）==');
  const fixtureSource = path.join(SCRIPTS, 'fixtures', 'collab', 'official-host-process.mjs');
  const fixtureAlias = path.join(
    SCRIPTS, 'fixtures', 'collab', `.smoke-entry-host-${process.pid}.mjs`,
  );
  const fixtureLinked = makeFileLink(fixtureSource, fixtureAlias);
  if (fixtureLinked) repoAliases.push(fixtureAlias);
  const probePath = tempPath('host-entry-probe.mjs');
  writeFileSync(probePath, [
    "import { fork } from 'node:child_process';",
    "import path from 'node:path';",
    'const [entry, cwd, tempDir, marker] = process.argv.slice(2);',
    "const missingPath = path.join(tempDir, marker);",
    'const child = fork(entry, [], {',
    '  cwd,',
    "  env: { ...process.env, NODE_OPTIONS: '' },",
    "  execArgv: ['--preserve-symlinks-main'],",
    "  stdio: ['ignore', 'ignore', 'pipe', 'ipc'],",
    '});',
    "let stderr = '';",
    'let finished = false;',
    "let sendAttempted = false;",
    'let sendTimer;',
    'let overall;',
    'const finish = (result) => {',
    '  if (finished) return;',
    '  finished = true;',
    '  clearTimeout(sendTimer);',
    '  clearTimeout(overall);',
    '  process.stdout.write(JSON.stringify({ marker, ...result, stderr: stderr.slice(0, 16384) }));',
    '  process.exit(0);',
    '};',
    "child.stderr.setEncoding('utf8');",
    "child.stderr.on('data', (chunk) => {",
    '  if (stderr.length < 16384) stderr += chunk.slice(0, 16384 - stderr.length);',
    '});',
    "child.once('error', (error) => finish({ phase: 'spawn_error', spawnError: String(error) }));",
    "child.once('close', (code, signal) => finish({",
    "  phase: sendAttempted ? 'closed_after_send' : 'closed_before_send',",
    '  code,',
    '  signal,',
    '}));',
    'sendTimer = setTimeout(() => {',
    '  if (finished) return;',
    '  if (!child.connected) {',
    "    finish({ phase: 'not_connected', spawnError: 'IPC channel not connected' });",
    '    return;',
    '  }',
    '  sendAttempted = true;',
    '  const payload = {',
    '    fixture: {',
    '      configPath: missingPath,',
    '      binaries: { codex: missingPath, kimi: missingPath, claude: missingPath },',
    '    },',
    '    root: cwd,',
    '  };',
    '  try {',
    '    child.send(payload, (error) => {',
    "      if (error) finish({ phase: 'send_error', sendError: String(error) });",
    '    });',
    '  } catch (error) {',
    "    finish({ phase: 'send_error', sendError: String(error) });",
    '  }',
    '}, 250);',
    'overall = setTimeout(() => {',
    '  if (finished) return;',
    "  try { child.kill('SIGKILL'); } catch { /* ignore */ }",
    "  finish({ phase: 'timeout', timedOut: true });",
    '}, 8000);',
    '',
  ].join('\n'));
  const isHostHandlerProof = (parsed, marker) => Boolean(
    parsed
    && parsed.phase === 'closed_after_send'
    && parsed.timedOut !== true
    && !parsed.spawnError
    && !parsed.sendError
    && parsed.signal === null
    && typeof parsed.code === 'number'
    && parsed.code !== 0
    && parsed.marker === marker
    && typeof parsed.stderr === 'string'
    && parsed.stderr.includes(marker)
    && /ENOENT/.test(parsed.stderr),
  );
  if (fixtureLinked) {
    const marker = `relay-host-handler-proof-${process.pid}-${Date.now()}`;
    const probe = run([probePath, fixtureAlias, ROOT, tmpRoot, marker], { timeout: 20000 });
    const parsed = parseJson(probe.stdout);
    ok(
      probe.status === 0 && isHostHandlerProof(parsed, marker),
      'official-host-process 经符号链接 + --preserve-symlinks-main 进入主程序并执行消息处理器',
      combined(probe),
    );
  } else {
    skip('official-host-process 符号链接入口（本机无符号链接特权）');
  }
  {
    const brokenPath = tempPath('broken-host-fixture.mjs');
    writeFileSync(brokenPath, "throw new Error('host probe immediate throw');\n");
    const brokenMarker = `relay-host-negative-proof-${process.pid}-${Date.now()}`;
    const brokenProbe = run([probePath, brokenPath, ROOT, tmpRoot, brokenMarker], { timeout: 20000 });
    const brokenParsed = parseJson(brokenProbe.stdout);
    ok(
      brokenProbe.status === 0
        && brokenParsed
        && !isHostHandlerProof(brokenParsed, brokenMarker)
        && /host probe immediate throw/.test(brokenParsed.stderr),
      '宿主入口探针反向控制：启动即抛异常不被判为进入主程序',
      combined(brokenProbe),
    );
  }

  console.log('\n== D. 协调器 / 宿主 / E2E / Claude 权限宿主入口（F3/R1/R2）==');
  {
    const e2e = path.join(SCRIPTS, 'e2e-collab.mjs');
    const direct = run([e2e, '--plan']);
    const directPlan = parseJson(direct.stdout);
    ok(
      direct.status === 0 && directPlan?.mode === 'plan' && directPlan?.schemaVersion === 1,
      'e2e-collab 直接调用 --plan 输出计划 JSON',
      combined(direct),
    );
    const alias = tempPath('e2e-collab.mjs');
    const aliasLinked = makeFileLink(e2e, alias);
    if (aliasLinked) {
      const linked = run([alias, '--plan']);
      const linkedPlan = parseJson(linked.stdout);
      ok(
        linked.status === 0 && linkedPlan?.mode === 'plan' && linkedPlan?.schemaVersion === 1,
        'e2e-collab 经符号链接调用 --plan 输出计划 JSON',
        combined(linked),
      );
      const externalPreserved = run(['--preserve-symlinks-main', alias, '--plan']);
      ok(
        externalPreserved.status !== 0
          && /ERR_MODULE_NOT_FOUND/.test(externalPreserved.stderr),
        '支持边界：多文件入口经外部符号链接 + --preserve-symlinks-main 依 Node loader 报 ERR_MODULE_NOT_FOUND',
        combined(externalPreserved),
      );
    } else {
      skip('e2e-collab 符号链接入口（本机无符号链接特权）');
    }
    if (repoLinked) {
      const viaDir = path.join(repoLink, 'scripts', 'e2e-collab.mjs');
      const dirPreserved = run(['--preserve-symlinks-main', viaDir, '--plan']);
      const dirPlan = parseJson(dirPreserved.stdout);
      ok(
        dirPreserved.status === 0 && dirPlan?.mode === 'plan' && dirPlan?.schemaVersion === 1,
        'e2e-collab 经符号链接父目录 + --preserve-symlinks-main 输出计划 JSON',
        combined(dirPreserved),
      );
      const envPreserved = run([viaDir, '--plan'], {
        env: { NODE_OPTIONS: '--preserve-symlinks-main' },
      });
      const envPlan = parseJson(envPreserved.stdout);
      ok(
        envPreserved.status === 0 && envPlan?.mode === 'plan' && envPlan?.schemaVersion === 1,
        'e2e-collab 经符号链接父目录 + NODE_OPTIONS=--preserve-symlinks-main 输出计划 JSON',
        combined(envPreserved),
      );
    } else {
      skip('e2e-collab 符号链接父目录入口（本机无符号链接特权）');
    }
    checkImportPurity({
      label: 'e2e-collab',
      entryPath: e2e,
      exportCheck: "typeof mod.validateOfflineGateEvidence === 'function'",
      extraArgs: ['--plan'],
      aliasPath: aliasLinked ? alias : null,
      aliasLabel: '外部符号链接',
    });
  }
  {
    const coordinator = path.join(ROOT, 'src', 'engines', 'collab', 'coordinator.mjs');
    const direct = run([coordinator]);
    ok(
      direct.status === 2 && direct.stderr.includes('usage: node coordinator.mjs --serve --root'),
      'coordinator 直接调用无参数输出 usage 并退出 2',
      combined(direct),
    );
    const alias = tempPath('coordinator.mjs');
    const aliasLinked = makeFileLink(coordinator, alias);
    if (aliasLinked) {
      const linked = run([alias]);
      ok(
        linked.status === 2 && linked.stderr.includes('usage: node coordinator.mjs --serve --root'),
        'coordinator 经符号链接无参数输出 usage 并退出 2',
        combined(linked),
      );
    } else {
      skip('coordinator 符号链接入口（本机无符号链接特权）');
    }
    if (repoLinked) {
      const viaDir = path.join(repoLink, 'src', 'engines', 'collab', 'coordinator.mjs');
      const dirPreserved = run(['--preserve-symlinks-main', viaDir]);
      ok(
        dirPreserved.status === 2
          && dirPreserved.stderr.includes('usage: node coordinator.mjs --serve --root'),
        'coordinator 经符号链接父目录 + --preserve-symlinks-main 输出 usage 并退出 2',
        combined(dirPreserved),
      );
    } else {
      skip('coordinator 符号链接父目录入口（本机无符号链接特权）');
    }
    checkImportPurity({
      label: 'coordinator',
      entryPath: coordinator,
      exportCheck: "typeof mod.startCoordinator === 'function'",
      aliasPath: aliasLinked ? alias : null,
      aliasLabel: '外部符号链接',
    });
  }
  {
    const host = path.join(ROOT, 'src', 'engines', 'collab', 'host.mjs');
    const direct = run([host]);
    ok(
      direct.status === 2 && direct.stderr.includes('usage: node host.mjs <run|serve> --config <private-config>'),
      'host 直接调用无参数输出 usage 并退出 2',
      combined(direct),
    );
    const alias = tempPath('host.mjs');
    const aliasLinked = makeFileLink(host, alias);
    if (aliasLinked) {
      const linked = run([alias]);
      ok(
        linked.status === 2 && linked.stderr.includes('usage: node host.mjs <run|serve> --config <private-config>'),
        'host 经符号链接无参数输出 usage 并退出 2',
        combined(linked),
      );
    } else {
      skip('host 符号链接入口（本机无符号链接特权）');
    }
    if (repoLinked) {
      const viaDir = path.join(repoLink, 'src', 'engines', 'collab', 'host.mjs');
      const dirPreserved = run(['--preserve-symlinks-main', viaDir]);
      ok(
        dirPreserved.status === 2
          && dirPreserved.stderr.includes('usage: node host.mjs <run|serve> --config <private-config>'),
        'host 经符号链接父目录 + --preserve-symlinks-main 输出 usage 并退出 2',
        combined(dirPreserved),
      );
    } else {
      skip('host 符号链接父目录入口（本机无符号链接特权）');
    }
    checkImportPurity({
      label: 'host',
      entryPath: host,
      exportCheck: "typeof mod.loadConfiguredCoordinatorOptions === 'function'",
      aliasPath: aliasLinked ? alias : null,
      aliasLabel: '外部符号链接',
    });
  }
  {
    const broker = path.join(ROOT, 'src', 'engines', 'collab', 'adapters', 'claude-permission-host.mjs');
    const input = '{not-json}\n';
    const direct = run([broker, '--mcp-broker'], { input });
    ok(
      direct.status === 0 && /"code":-32700/.test(direct.stdout),
      'claude-permission-host 直接调用 --mcp-broker 返回 JSON-RPC parse error',
      combined(direct),
    );
    const alias = tempPath('claude-permission-host.mjs');
    const aliasLinked = makeFileLink(broker, alias);
    if (aliasLinked) {
      const linked = run([alias, '--mcp-broker'], { input });
      ok(
        linked.status === 0 && /"code":-32700/.test(linked.stdout),
        'claude-permission-host 经符号链接调用 --mcp-broker 启动 broker',
        combined(linked),
      );
    } else {
      skip('claude-permission-host 符号链接入口（本机无符号链接特权）');
    }
    if (repoLinked) {
      const viaDir = path.join(
        repoLink, 'src', 'engines', 'collab', 'adapters', 'claude-permission-host.mjs',
      );
      const dirPreserved = run(['--preserve-symlinks-main', viaDir, '--mcp-broker'], { input });
      ok(
        dirPreserved.status === 0 && /"code":-32700/.test(dirPreserved.stdout),
        'claude-permission-host 经符号链接父目录 + --preserve-symlinks-main 启动 broker',
        combined(dirPreserved),
      );
    } else {
      skip('claude-permission-host 符号链接父目录入口（本机无符号链接特权）');
    }
    checkImportPurity({
      label: 'claude-permission-host',
      entryPath: broker,
      exportCheck: "typeof mod.createClaudePermissionHostAdapter === 'function'",
      extraArgs: ['--mcp-broker'],
      input,
      aliasPath: aliasLinked ? alias : null,
      aliasLabel: '外部符号链接',
    });
  }

  console.log('\n== E. Node preset 模板启动（F4/R1）==');
  const projectRoot = tempPath('初始化 项目 #1 %20');
  const init = run(
    [CLI, 'relay_init', '--json', JSON.stringify({ root: projectRoot, name: '演示项目' })],
    { timeout: 120000 },
  );
  const projectEntry = path.join(projectRoot, 'src', 'index.js');
  ok(
    init.status === 0 && existsSync(projectEntry),
    'relay_init 在含中文、空格、#、% 的路径创建 Node preset',
    combined(init),
  );
  if (existsSync(projectEntry)) {
    const direct = run(['src/index.js'], { cwd: projectRoot });
    ok(
      direct.status === 0 && direct.stdout.trim() === '演示项目 ready',
      'preset 在含中文、空格、#、% 的路径下直接启动有输出',
      combined(direct),
    );
    const fileLink = path.join(specialAliasDir, 'preset-entry-link.mjs');
    const fileLinked = makeFileLink(projectEntry, fileLink);
    if (fileLinked) {
      const linked = run([fileLink]);
      ok(
        linked.status === 0 && linked.stdout.trim() === '演示项目 ready',
        'preset 经符号链接文件启动有输出',
        combined(linked),
      );
      const preserved = run(['--preserve-symlinks-main', fileLink]);
      ok(
        preserved.status === 0 && preserved.stdout.trim() === '演示项目 ready',
        'preset 经符号链接文件 + --preserve-symlinks-main 启动有输出',
        combined(preserved),
      );
    } else {
      skip('preset 符号链接文件启动（本机无符号链接特权）');
    }
    const dirLink = tempPath('preset-dir-link');
    if (makeDirLink(projectRoot, dirLink)) {
      const linked = run([path.join(dirLink, 'src', 'index.js')]);
      ok(
        linked.status === 0 && linked.stdout.trim() === '演示项目 ready',
        'preset 经符号链接目录启动有输出',
        combined(linked),
      );
    } else {
      skip('preset 符号链接目录启动（本机无符号链接特权）');
    }
    checkImportPurity({
      label: 'Node preset 模板入口',
      entryPath: projectEntry,
      exportCheck: "typeof mod.main === 'function'",
      aliasPath: fileLinked ? fileLink : null,
      aliasLabel: '外部符号链接',
    });
  }

  console.log('\n== F. 子进程环境隔离与 legacy 回退逻辑 ==');
  {
    const envProbe = run(['--input-type=module', '-e', 'console.log(process.env.NODE_OPTIONS || "")']);
    ok(
      envProbe.status === 0 && !/preserve[-_]symlinks/i.test(envProbe.stdout),
      '子进程环境剥离继承的 preserve-symlinks flags',
      combined(envProbe),
    );
    const stripCases = [
      ['纯 flag', '--preserve-symlinks-main', ''],
      ['双引号 flag', '"--preserve-symlinks-main"', ''],
      ['单引号 inert 原样保留', "'--preserve-symlinks-main'", "'--preserve-symlinks-main'"],
      ['下划线别名', '--preserve_symlinks_main', ''],
      ['混合下划线别名', '--preserve-symlinks_main', ''],
      ['no 下划线别名', '--no_preserve_symlinks_main', ''],
      ['等号 true', '--preserve-symlinks-main=true', ''],
      ['等号 false', '--preserve-symlinks-main=false', ''],
      ['等号空值', '--preserve-symlinks-main=', ''],
      ['分段双引号', '--preserve-symlinks"-"main', ''],
      ['外层分段双引号', '"--preserve-symlinks"-main', ''],
      ['非 main 别名', '--preserve_symlinks', ''],
      ['双下划线原样保留', '--preserve__symlinks__main', '--preserve__symlinks__main'],
      ['扩展后缀原样保留', '--preserve-symlinks-mainx', '--preserve-symlinks-mainx'],
      ['反斜杠原样保留', '--preserve\\-symlinks-main', '--preserve\\-symlinks-main'],
      ['等号选项值不改写', '--title=--preserve-symlinks-main', '--title=--preserve-symlinks-main'],
      ['前后空白随 flag 清除', '  --preserve-symlinks-main  ', ''],
      ['多 flag 移除保留其它', '--preserve-symlinks-main --preserve_symlinks_main --trace-warnings', '--trace-warnings'],
      ['引号内类似 flag 不改写', '--require "/tmp/a --preserve-symlinks-main b.cjs"', '--require "/tmp/a --preserve-symlinks-main b.cjs"'],
      ['双空格 import 路径前 flag', '--preserve-symlinks-main --import "/tmp/a  b/mod.mjs"', '--import "/tmp/a  b/mod.mjs"'],
      ['双空格 import 路径后 flag', '--import "/tmp/a  b/mod.mjs" --preserve-symlinks-main', '--import "/tmp/a  b/mod.mjs"'],
      ['无 flag 时字节恒等', '--trace-warnings   --no-warnings', '--trace-warnings   --no-warnings'],
      ['中间 flag 移除保留其它参数', '--trace-warnings    --preserve-symlinks-main    --no-warnings', '--trace-warnings --no-warnings'],
      ['空引号 token 保留', '--title "" --preserve-symlinks-main', '--title ""'],
      ['空引号后 flag', '"" --preserve-symlinks-main', '""'],
      ['未闭合引号原样交给 Node', '"--preserve-symlinks-main', '"--preserve-symlinks-main'],
      ['双引号内转义引号后保留', String.raw`--title="a\"b" --preserve-symlinks-main`, String.raw`--title="a\"b"`],
      ['转义引号 conditions 参数', String.raw`--conditions="a\"b" --preserve_symlinks_main`, String.raw`--conditions="a\"b"`],
      ['双引号内多组转义引号', String.raw`--title="a\"b\" c" --preserve_symlinks_main --trace-warnings`, String.raw`--title="a\"b\" c" --trace-warnings`],
      ['双引号内转义反斜杠', String.raw`--title="a\\" --preserve-symlinks-main`, String.raw`--title="a\\"`],
      ['双引号内转义空格', String.raw`--title="a\ b" --preserve-symlinks-main`, String.raw`--title="a\ b"`],
      ['双引号内末尾转义引号未闭合原样保留', String.raw`--title="a\"`, String.raw`--title="a\"`],
      ['双引号外反斜杠不转义引号', String.raw`--title=a\" --preserve-symlinks-main`, String.raw`--title=a\" --preserve-symlinks-main`],
      ['tab 非分隔符时原样保留', '--trace-warnings\t--no-warnings', '--trace-warnings\t--no-warnings'],
      ['仅空白归一为空串', '   ', ''],
    ];
    for (const [label, input, expected] of stripCases) {
      const actual = stripSymlinkFlagsFromNodeOptions(input);
      ok(
        actual === expected,
        `NODE_OPTIONS 清理：${label}`,
        `got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`,
      );
    }
    const matcherCases = [
      ['--preserve-symlinks-main', true],
      ['--preserve-symlinks', true],
      ['--preserve_symlinks_main', true],
      ['--no_preserve_symlinks_main', true],
      ['--preserve-symlinks-main=false', true],
      ['--preserve__symlinks__main', false],
      ['--preserve-symlinks-mainx', false],
      ['--title=--preserve-symlinks-main', false],
      ['--preserve\\-symlinks-main', false],
    ];
    for (const [input, expected] of matcherCases) {
      ok(
        isPreserveSymlinksOptionValue(input) === expected,
        `preserve-symlinks 选项名匹配：${JSON.stringify(input)}`,
      );
    }
    const sanitizedArgv = sanitizedChildExecArgv([
      '--preserve-symlinks-main',
      '--preserve_symlinks_main',
      '--preserve-symlinks-main=false',
      '--no_preserve_symlinks_main',
      '--trace-warnings',
      '--require=/tmp/a  b/reg.cjs',
    ]);
    ok(
      JSON.stringify(sanitizedArgv) === JSON.stringify([
        '--trace-warnings',
        '--require=/tmp/a  b/reg.cjs',
      ]),
      'execArgv 清理覆盖下划线与等号别名并保留其它参数',
      JSON.stringify(sanitizedArgv),
    );
    const spacedDir = tempPath('env  spaced  preload');
    mkdirSync(spacedDir, { recursive: true });
    const spacedPreload = path.join(spacedDir, 'register.mjs');
    writeFileSync(spacedPreload, 'globalThis.__relaySpacedPreload = true;\n', 'utf8');
    const spacedOption = `--import "${pathToFileURL(spacedPreload).href}"`;
    const inheritedClean = sanitizedChildEnv({}, {
      NODE_OPTIONS: `--preserve_symlinks_main ${spacedOption}`,
    });
    ok(
      inheritedClean.NODE_OPTIONS === spacedOption,
      'sanitizedChildEnv 剥离下划线别名并原样保留带连续空格的 --import 路径',
      JSON.stringify(inheritedClean.NODE_OPTIONS),
    );
    const spacedRun = run(
      ['-e', 'console.log(globalThis.__relaySpacedPreload === true)'],
      { env: { NODE_OPTIONS: inheritedClean.NODE_OPTIONS } },
    );
    ok(
      spacedRun.status === 0 && spacedRun.stdout.trim() === 'true',
      '清理后的 NODE_OPTIONS 带连续空格 --import 路径可加载',
      combined(spacedRun),
    );
    const explicitEnv = sanitizedChildEnv(
      { NODE_OPTIONS: '--preserve-symlinks-main' },
      { NODE_OPTIONS: '--trace-warnings' },
    );
    ok(
      explicitEnv.NODE_OPTIONS === '--preserve-symlinks-main',
      'sanitizedChildEnv 保留显式传入的 NODE_OPTIONS',
    );
    const inheritedTestFilter = sanitizedChildEnv({}, {
      NODE_OPTIONS: '--test_name_pattern=zz_no_such_test --require ./fixture.cjs',
    });
    ok(
      inheritedTestFilter.NODE_OPTIONS === '--require ./fixture.cjs',
      'sanitizedChildEnv 清除继承的测试过滤器并保留无关参数',
      JSON.stringify(inheritedTestFilter.NODE_OPTIONS),
    );
    const filteredCi = run(['--test', 'scripts/smoke-ci-workflow.mjs'], {
      env: {
        NODE_OPTIONS: '--test_name_pattern=zz_no_such_test',
        RELAY_SKIP_FULL_GATE: '1',
      },
    });
    ok(
      filteredCi.status !== 0 && /suppressed 27 CI workflow tests|not allowed in NODE_OPTIONS/.test(combined(filteredCi)),
      'NODE_OPTIONS 过滤 CI workflow 时必须失败而非文件级假绿',
      combined(filteredCi),
    );
    const helperUrl = pathToFileURL(path.join(ROOT, 'src', 'main-entry.mjs')).href;
    const targetPath = path.join(SCRIPTS, 'collab-gate-cases.mjs');
    const targetUrl = pathToFileURL(targetPath).href;
    const linkPath = tempPath('fallback-target-link.mjs');
    const linkLinked = makeFileLink(targetPath, linkPath);
    const missingPath = tempPath('fallback-missing-target.mjs');
    const cases = [
      { name: 'authoritative main=true 优先', meta: { url: targetUrl, main: true }, argv: missingPath, execArgv: ['-e'], expected: true },
      { name: 'authoritative main=false 优先', meta: { url: targetUrl, main: false }, argv: targetPath, execArgv: [], expected: false },
      { name: 'legacy 原始路径', meta: { url: targetUrl }, argv: targetPath, execArgv: [], expected: true },
      { name: 'legacy eval -e', meta: { url: targetUrl }, argv: targetPath, execArgv: ['-e', 'code'], expected: false },
      { name: 'legacy eval --eval=', meta: { url: targetUrl }, argv: targetPath, execArgv: ['--eval=code'], expected: false },
      { name: 'legacy print -p', meta: { url: targetUrl }, argv: targetPath, execArgv: ['-p', 'code'], expected: false },
      { name: 'legacy stdin -', meta: { url: targetUrl }, argv: '-', execArgv: [], expected: false },
      { name: 'legacy 不可解析路径', meta: { url: targetUrl }, argv: missingPath, execArgv: [], expected: false },
    ];
    if (linkLinked) {
      cases.push({
        name: 'legacy realpath 符号链接', meta: { url: targetUrl }, argv: linkPath, execArgv: [], expected: true,
      });
    }
    const implementationUrls = [
      helperUrl,
      pathToFileURL(path.join(SCRIPTS, 'validate-plugin.mjs')).href,
      pathToFileURL(path.join(ROOT, 'templates', 'presets', 'node', 'src', 'index.js')).href,
    ];
    const fallbackCode = [
      'const implementations = [];',
      `for (const url of ${JSON.stringify(implementationUrls)}) implementations.push((await import(url)).isMainEntry);`,
      `const cases = ${JSON.stringify(cases)};`,
      'const results = cases.map(({ name, meta, argv, execArgv }) => [name, implementations.map((isMainEntry) => Boolean(isMainEntry(meta, argv, execArgv)))]);',
      'console.log(JSON.stringify(results));',
    ].join('\n');
    const fallbackRun = run(['--input-type=module', '-e', fallbackCode]);
    const fallbackResults = parseJson(fallbackRun.stdout);
    if (fallbackRun.status === 0 && Array.isArray(fallbackResults)) {
      for (const { name, expected } of cases) {
        const entry = fallbackResults.find((item) => item[0] === name);
        ok(
          Boolean(entry) && entry[1].length === implementationUrls.length
            && entry[1].every((value) => value === expected),
          `main-entry 三实现等价：${name}`,
          `${JSON.stringify(entry)}\n${combined(fallbackRun)}`,
        );
      }
    } else {
      ok(false, 'main-entry legacy 回退逻辑探针', combined(fallbackRun));
    }
    if (process.env.RELAY_ENTRYPOINT_SKIP_SELF_TEST !== '1') {
      const skippedSymlinks = run([path.join(SCRIPTS, 'smoke-entrypoints.mjs')], {
        env: {
          RELAY_ENTRYPOINT_SKIP_SELF_TEST: '1',
          RELAY_REQUIRE_SYMLINK_ENTRY_TESTS: '1',
          RELAY_TEST_SIMULATE_SYMLINK_UNAVAILABLE: '1',
        },
      });
      ok(
        skippedSymlinks.status !== 0 && /required symlink coverage was skipped/.test(combined(skippedSymlinks)),
        '符号链接覆盖被跳过不得静默假绿',
        combined(skippedSymlinks).slice(-1600),
      );
    }
  }
} catch (error) {
  fail += 1;
  console.log(`\n✗ FATAL: ${error?.stack || error}`);
} finally {
  const cleanupErrors = [];
  for (const alias of repoAliases) {
    try {
      try {
        rmSync(alias, { force: true });
      } catch (error) {
        if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EISDIR'].includes(error?.code)) {
          rmSync(alias, { force: true, recursive: true });
        } else {
          throw error;
        }
      }
    } catch (error) {
      cleanupErrors.push(String(error));
    }
  }
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch (error) { cleanupErrors.push(String(error)); }
  if (cleanupErrors.length > 0) {
    fail += cleanupErrors.length;
    console.log(`\n  ✗ FAIL cleanup — ${cleanupErrors.join('; ').slice(0, 600)}`);
  }
  const requireSymlinkCoverage = process.platform !== 'win32'
    || process.env.RELAY_REQUIRE_SYMLINK_ENTRY_TESTS === '1';
  if (requireSymlinkCoverage && skipped > 0) {
    fail += 1;
    console.log(`\n  ✗ FAIL required symlink coverage was skipped (${skipped} cases)`);
  }
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败${skipped ? ` / ${skipped} 跳过` : ''}`);
  process.exitCode = fail === 0 ? 0 : 1;
}
