import { randomUUID } from 'node:crypto';

// Brings a fixture's Claude stream-json lines up to the canonical result shape
// that src/engines/collab/adapters/claude.mjs requires.

export const canonicalClaudeFixtureStdout = (stdout, invocation = {}) => {
  const args = Array.isArray(invocation.args) ? invocation.args : [];
  const sessionArgIndex = args.indexOf('--session-id');
  const invocationSessionId = sessionArgIndex >= 0
    ? args.at(sessionArgIndex + 1)
    : undefined;
  const rawLines = String(stdout || '').split(/\r?\n/);
  const fallbackSessionId = rawLines.reduce((found, line) => {
    try {
      const parsed = JSON.parse(line);
      return found || (typeof parsed?.session_id === 'string' && parsed.session_id);
    } catch {
      return found;
    }
  }, undefined);
  const lines = rawLines.map((line) => {
    if (!line.trim()) return line;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      return line;
    }
    if (
      raw?.type !== 'result'
      || raw?.subtype !== 'success'
      || raw.is_error === true
      || Object.hasOwn(raw, 'uuid')
      || !Object.hasOwn(raw, 'result')
    ) {
      return line;
    }
    return JSON.stringify({
      ...raw,
      is_error: raw.is_error ?? false,
      session_id: invocationSessionId || raw.session_id || fallbackSessionId,
      uuid: raw.uuid || randomUUID(),
      duration_ms: raw.duration_ms ?? 0,
      duration_api_ms: raw.duration_api_ms ?? 0,
      num_turns: raw.num_turns ?? 1,
      stop_reason: raw.stop_reason ?? null,
      total_cost_usd: raw.total_cost_usd ?? 0,
      usage: raw.usage ?? {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        cache_creation: null,
        server_tool_use: null,
        service_tier: null,
      },
      modelUsage: raw.modelUsage ?? {},
      permission_denials: raw.permission_denials ?? [],
    });
  });
  return lines.join('\n');
};
