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
