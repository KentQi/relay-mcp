// {{PROJECT_NAME}} — 源码入口(preset: node)
// 结构约定:源码只进 src/,测试只进 tests/,构建/工具脚本进 scripts/;
// 新顶层目录需修宪(.relay/manifest.json 白名单),详见 AGENTS.md。
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function main() {
  return '{{PROJECT_NAME}} ready';
}

// 生成项目需要自包含；与 src/main-entry.mjs 同源，由入口回归逐用例核对。
export const isMainEntry = (
  importMeta,
  argvEntry = process.argv[1],
  execArgv = process.execArgv,
) => {
  if (typeof importMeta?.main === 'boolean') return importMeta.main;
  const metaUrl = typeof importMeta === 'string' ? importMeta : importMeta?.url;
  if (!metaUrl || !argvEntry || argvEntry === '-') return false;
  if (execArgv.some((arg) => (
    arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print'
    || arg.startsWith('--eval=') || arg.startsWith('--print=')
    || (/^-[^-]/.test(arg) && /[ep]/.test(arg.slice(1)))
  ))) return false;
  let selfPath;
  try {
    selfPath = fileURLToPath(metaUrl);
  } catch {
    return false;
  }
  if (resolve(argvEntry) === resolve(selfPath)) return true;
  try {
    return realpathSync(resolve(argvEntry)) === realpathSync(selfPath);
  } catch {
    return false;
  }
};

if (isMainEntry(import.meta)) {
  console.log(main());
}
