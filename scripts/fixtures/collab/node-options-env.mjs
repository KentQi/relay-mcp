import {
  rebuildNodeOptions,
  tokenizeNodeOptions,
} from '../../../src/node-options.mjs';

const PRESERVE_SYMLINKS_OPTION = /^--(?:no-)?preserve-symlinks(?:-main)?$/;

export const isPreserveSymlinksOptionValue = (value) => {
  if (typeof value !== 'string' || !value.startsWith('--')) return false;
  const eq = value.indexOf('=');
  const name = (eq === -1 ? value : value.slice(0, eq)).replaceAll('_', '-');
  return PRESERVE_SYMLINKS_OPTION.test(name);
};

export const stripSymlinkFlagsFromNodeOptions = (input = '') => {
  const raw = String(input ?? '');
  if (raw === '') return '';
  const tokens = tokenizeNodeOptions(raw);
  if (tokens === null) return raw;
  if (tokens.length === 0) return '';
  const keep = tokens.map((token) => !isPreserveSymlinksOptionValue(token.value));
  return rebuildNodeOptions(raw, tokens, keep);
};

export const sanitizedChildEnv = (overrides = {}, baseEnv = process.env) => {
  const env = { ...baseEnv, ...overrides };
  if (!Object.hasOwn(overrides, 'NODE_OPTIONS')) {
    const cleaned = stripSymlinkFlagsFromNodeOptions(env.NODE_OPTIONS);
    if (cleaned) env.NODE_OPTIONS = cleaned;
    else delete env.NODE_OPTIONS;
  }
  return env;
};

export const sanitizedChildExecArgv = (execArgv = process.execArgv) => (
  execArgv.filter((arg) => !isPreserveSymlinksOptionValue(arg))
);
