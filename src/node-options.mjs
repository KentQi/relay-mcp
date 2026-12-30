// Node 的 NODE_OPTIONS 仅以 ASCII 空格分隔 token；双引号分组并解码去除，
// 双引号内反斜杠转义下一字符，单引号与双引号外反斜杠按普通字符处理；
// 未闭合引号或双引号内末尾悬空转义返回 null，原样交给 Node 报错。
export const tokenizeNodeOptions = (input) => {
  const tokens = [];
  let index = 0;
  const length = input.length;
  while (index < length) {
    while (index < length && input[index] === ' ') index += 1;
    if (index >= length) break;
    const start = index;
    let inQuotes = false;
    let value = '';
    while (index < length) {
      const char = input[index];
      if (char === '\\' && inQuotes) {
        if (index + 1 >= length) return null;
        value += input[index + 1];
        index += 2;
        continue;
      }
      if (char === '"') {
        inQuotes = !inQuotes;
        index += 1;
        continue;
      }
      if (char === ' ' && !inQuotes) break;
      value += char;
      index += 1;
    }
    if (inQuotes) return null;
    tokens.push({ start, end: index, value });
  }
  return tokens;
};

export const rebuildNodeOptions = (input, tokens, keep) => {
  const raw = String(input ?? '');
  if (raw === '') return '';
  if (tokens === null) return raw;
  if (tokens.length === 0) return '';
  if (keep.every(Boolean)) return raw;
  let output = '';
  let previousKept = -1;
  let removedSinceKept = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!keep[index]) {
      removedSinceKept = true;
      continue;
    }
    if (previousKept === -1) {
      output += removedSinceKept ? '' : raw.slice(0, token.start);
    } else {
      const gap = raw.slice(tokens[previousKept].end, token.start);
      output += removedSinceKept ? ' ' : gap;
    }
    output += raw.slice(token.start, token.end);
    previousKept = index;
    removedSinceKept = false;
  }
  if (previousKept !== -1 && !removedSinceKept) {
    output += raw.slice(tokens[previousKept].end);
  }
  return output.trim() === '' ? '' : output;
};

// Node 22/24/26 中未写 =value 时，下一个 token 是独立值的测试选项。
const TEST_CONTEXT_VALUE_OPTIONS = new Set([
  '--experimental-test-isolation',
  '--experimental-test-tag-filter',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-timeout',
]);

export const normalizeNodeOptionName = (value) => {
  const eq = value.indexOf('=');
  return (eq === -1 ? value : value.slice(0, eq)).replaceAll('_', '-');
};

export const isTestContextOptionName = (name) => (
  /^--test(?:-|$)/.test(name) || /^--experimental-test-/.test(name)
);

export const hasTestContextNodeOptions = (raw) => {
  if (typeof raw !== 'string') return false;
  const tokens = tokenizeNodeOptions(raw);
  return tokens !== null && tokens.some((token) => (
    isTestContextOptionName(normalizeNodeOptionName(token.value))
  ));
};

// --test 本身会被 Node 拒绝；过滤类选项及其下划线别名可能真实筛掉用例。
export const stripTestContextFromNodeOptions = (raw) => {
  const tokens = tokenizeNodeOptions(raw);
  if (tokens === null) return raw;
  if (tokens.length === 0) return '';
  const keep = new Array(tokens.length).fill(true);
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    const name = normalizeNodeOptionName(value);
    if (!isTestContextOptionName(name)) continue;
    keep[index] = false;
    if (!value.includes('=') && TEST_CONTEXT_VALUE_OPTIONS.has(name)) {
      const next = tokens[index + 1];
      if (next && !next.value.startsWith('--')) {
        keep[index + 1] = false;
        index += 1;
      }
    }
  }
  return rebuildNodeOptions(raw, tokens, keep);
};
