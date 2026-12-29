import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);

const isEvalInvocation = (execArgv) => execArgv.some((arg) => (
  EVAL_FLAGS.has(arg)
  || arg.startsWith('--eval=')
  || arg.startsWith('--print=')
  || (/^-[^-]/.test(arg) && /[ep]/.test(arg.slice(1)))
));

export const isMainEntry = (
  importMeta,
  argvEntry = process.argv[1],
  execArgv = process.execArgv,
) => {
  if (typeof importMeta?.main === 'boolean') return importMeta.main;

  const metaUrl = typeof importMeta === 'string' ? importMeta : importMeta?.url;
  if (!metaUrl || !argvEntry || argvEntry === '-') return false;
  if (isEvalInvocation(execArgv)) return false;

  let selfPath;
  try {
    selfPath = fileURLToPath(metaUrl);
  } catch {
    return false;
  }
  const candidate = resolve(argvEntry);
  const selfResolved = resolve(selfPath);
  if (candidate === selfResolved) return true;
  try {
    return realpathSync(candidate) === realpathSync(selfResolved);
  } catch {
    return false;
  }
};
