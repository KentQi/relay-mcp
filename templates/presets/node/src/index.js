// {{PROJECT_NAME}} — 源码入口(preset: node)
// 结构约定:源码只进 src/,测试只进 tests/,构建/工具脚本进 scripts/;
// 新顶层目录需修宪(.relay/manifest.json 白名单),详见 AGENTS.md。
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function main() {
  return '{{PROJECT_NAME}} ready';
}

const isMainEntry = () => {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  const entry = process.argv[1];
  if (!entry || entry === '-') return false;
  if (process.execArgv.some((arg) => (
    arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print'
    || arg.startsWith('--eval=') || arg.startsWith('--print=')
    || (/^-[^-]/.test(arg) && /[ep]/.test(arg.slice(1)))
  ))) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (resolve(entry) === resolve(selfPath)) return true;
  try {
    return realpathSync(resolve(entry)) === realpathSync(selfPath);
  } catch {
    return false;
  }
};

if (isMainEntry()) {
  console.log(main());
}
