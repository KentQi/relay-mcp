import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  ADAPTER_OPERATIONS,
  OBSERVABLE_ADAPTER_OPERATIONS,
  collabConstraintsDigest,
  normalizeAdapterCapability,
} from '../contract.mjs';
import {
  adapterOwnOperation,
  createAdapterCapabilityFacade,
} from '../adapter-facade.mjs';
import { validateCollabExecutionFenceHandle } from '../execution-fence.mjs';
import {
  completeProcessTree,
  observeProcessTreeExit,
  registerProcessTree,
} from '../platform.mjs';
import { guardTurnStart } from './turn-observations.mjs';
import { buildTurnPrompt } from './turn-prompt.mjs';
import {
  recoveryEventWindow,
  recoveryNextCursor,
} from './recovery-window.mjs';

const ENV_KEYS = Object.freeze([
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TZ',
  'NO_COLOR',
  'FORCE_COLOR',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'KIMI_CONFIG_HOME',
  'KIMI_HOME',
]);
const REGISTERED_OFFICIAL_CLI_ADAPTERS = new WeakMap();
const OFFICIAL_CLI_AUTHORITIES = Object.freeze({
  codex: Object.freeze({
    kind: 'codex-cli',
    adapterId: 'codex',
  }),
  claude: Object.freeze({
    kind: 'claude-cli',
    adapterId: 'claude-code',
  }),
  kimi: Object.freeze({
    kind: 'kimi-cli',
    adapterId: 'kimi-code',
  }),
});

const safeMessage = (error) => error?.message || String(error);

const digestText = (value) =>
  createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');

const failure = (status, code, message, details = null) => ({
  ok: false,
  status,
  code,
  message,
  details,
});

const success = (status, details = {}) => ({
  ok: true,
  status,
  ...details,
});

export const resolveAdapterBinary = ({ binary, envKey, command } = {}) => {
  const explicit = typeof binary === 'string' ? binary.trim() : '';
  if (explicit) return explicit;
  const selected = envKey && typeof process.env[envKey] === 'string'
    ? process.env[envKey].trim()
    : '';
  if (selected) return selected;
  if (typeof command !== 'string' || command.trim() === '') {
    throw new Error('adapter binary command is required');
  }
  return command;
};

export const collabAdapterCapability = (adapterId, profile = {}, defaults = {}) => {
  const operations = profile.operations || defaults.operations || [...ADAPTER_OPERATIONS];
  const raw = {
    adapterId,
    version: profile.version || defaults.version || 'unknown',
    verified: profile.verified === true,
    evidenceRef: profile.evidenceRef || defaults.evidenceRef,
    operations,
    ...(profile.models ? { models: profile.models } : {}),
    ...(profile.transport || defaults.transport
      ? { transport: profile.transport || defaults.transport }
      : {}),
    ...(profile.authentication ? { authentication: profile.authentication } : {}),
    ...(profile.catalogEvidenceRef || defaults.catalogEvidenceRef
      ? {
          catalogEvidenceRef:
            profile.catalogEvidenceRef || defaults.catalogEvidenceRef,
        }
      : {}),
    ...(profile.modelEfforts ? { modelEfforts: profile.modelEfforts } : {}),
    ...(profile.defaultModel ? { defaultModel: profile.defaultModel } : {}),
    ...(profile.defaultEffort ? { defaultEffort: profile.defaultEffort } : {}),
    ...(profile.effectiveConfigurations
      ? { effectiveConfigurations: profile.effectiveConfigurations }
      : {}),
    ...(profile.configurationEvidenceRef
      ? { configurationEvidenceRef: profile.configurationEvidenceRef }
      : {}),
    ...(profile.supportsEffort !== undefined
      ? { supportsEffort: profile.supportsEffort }
      : defaults.supportsEffort !== undefined
        ? { supportsEffort: defaults.supportsEffort }
        : {}),
    ...(profile.efforts
      ? { efforts: profile.efforts }
      : defaults.efforts
        ? { efforts: defaults.efforts }
        : {}),
  };
  return normalizeAdapterCapability(raw);
};

export const minimalAdapterEnvironment = (extra = {}) => {
  const env = {};
  for (const key of ENV_KEYS) {
    if (typeof process.env[key] === 'string' && process.env[key] !== '') {
      env[key] = process.env[key];
    }
  }
  for (const [key, value] of Object.entries(extra || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (value === undefined || value === null || value === false) {
      delete env[key];
    } else if (typeof value === 'string') {
      env[key] = value;
    }
  }
  return env;
};

export const defaultCommandRunner = async ({
  binary,
  args,
  cwd,
  env,
  input,
  signal,
  onStdoutLine = null,
  terminationGraceMs = 1000,
  registerTree = registerProcessTree,
  completeTree = completeProcessTree,
  observeTreeExit = observeProcessTreeExit,
}) =>
  new Promise((resolve) => {
    const child = spawn(binary, args, {
      cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stdoutLineBuffer = '';
    let stderr = '';
    let aborted = false;
    let terminationReason = null;
    let inputError = null;
    let settled = false;
    let killTimer = null;
    let registration = null;
    let registeredTree = null;
    let completedTree = null;
    let registrationError = null;
    const sentSignals = [];
    const emitStdoutLine = (line) => {
      if (typeof onStdoutLine !== 'function') return;
      const value = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (value.trim() === '') return;
      try {
        onStdoutLine(value);
      } catch {
        // The collector remains a bounded side channel to the result payload.
      }
    };
    const consumeStdoutLines = (chunk) => {
      if (typeof onStdoutLine !== 'function') return;
      stdoutLineBuffer += chunk;
      let newline = stdoutLineBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutLineBuffer.slice(0, newline);
        stdoutLineBuffer = stdoutLineBuffer.slice(newline + 1);
        emitStdoutLine(line);
        newline = stdoutLineBuffer.indexOf('\n');
      }
    };
    const flushStdoutLine = () => {
      if (stdoutLineBuffer === '') return;
      const line = stdoutLineBuffer;
      stdoutLineBuffer = '';
      emitStdoutLine(line);
    };

    const finish = (value, { exitObserved = false, spawnFailed = false } = {}) => {
      if (settled) return;
      flushStdoutLine();
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      Promise.resolve(registration)
        .then(async () => {
          if (spawnFailed) {
            return { state: 'spawn_failed', reason: 'spawn_failed' };
          }
          if (!registration) {
            return exitObserved
              ? { state: 'dead', reason: 'not_registered' }
              : { state: 'unconfirmable', reason: 'child_exit_unobserved' };
          }
          if (registrationError) {
            return {
              state: 'unconfirmable',
              reason: 'registration_failed',
            };
          }
          if (
            registeredTree?.record === null
            && registeredTree?.recordPath === null
          ) {
            return {
              state: 'dead',
              reason: 'exit_observed_before_registration',
            };
          }
          if (!registeredTree?.recordPath) {
            return {
              state: 'unconfirmable',
              reason: 'ownership_not_established',
            };
          }
          completedTree = registeredTree;
          if (exitObserved) {
            try {
              completedTree = await observeTreeExit(registeredTree, {
                exitCode: value.exitCode ?? null,
                signal: value.signal ?? null,
              });
            } catch (error) {
              return {
                state: 'unconfirmable',
                reason: error?.code || 'process_exit_observation_failed',
              };
            }
          }
          return completeTree(completedTree);
        })
        .catch((error) => ({
          state: 'unconfirmable',
          reason: error?.code || 'process_tree_completion_failed',
        }))
        .then((completion) => {
          const exited = completion.state === 'dead' || completion.state === 'reused';
          const spawnFailed = completion.state === 'spawn_failed';
          resolve({
            ...value,
            ...(!exited && !spawnFailed ? {
              status: 'effect_unknown',
              code: 'effect_unknown',
              effect: 'effect_unknown',
            } : {}),
            termination: {
              signals: [...sentSignals],
              exited,
              effect: spawnFailed ? 'spawn_failed' : exited ? 'exited' : 'effect_unknown',
              exitCode: value.exitCode ?? null,
              signal: value.signal ?? null,
              spawnError: spawnFailed ? value.spawnError || stderr : null,
              inputError: value.inputError || null,
              terminationReason: value.terminationReason || null,
              processTree: completedTree?.record || registeredTree?.record || null,
              processTreeState: completion.state,
              processTreeReason: completion.reason,
              ownershipError: registrationError?.code || null,
              closedAt: new Date().toISOString(),
            },
          });
        });
    };
    const signalGroup = (name) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, name);
        else child.kill(name);
        sentSignals.push(name);
      } catch {
        try {
          child.kill(name);
          sentSignals.push(name);
        } catch {
          // Process termination is reported through missing close evidence.
        }
      }
    };
    const terminate = (reason) => {
      if (terminationReason || settled) return;
      terminationReason = reason;
      if (reason === 'external_abort') aborted = true;
      signalGroup('SIGTERM');
      const grace = Number.isFinite(terminationGraceMs)
        ? Math.max(25, Math.min(terminationGraceMs, 10_000))
        : 1000;
      killTimer = setTimeout(() => {
        if (!settled) signalGroup('SIGKILL');
      }, grace);
    };

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk) => {
      const text = stdoutDecoder.write(chunk);
      if (text === '') return;
      stdout += text;
      consumeStdoutLines(text);
    });
    child.stderr.on('data', (chunk) => {
      stderr += stderrDecoder.write(chunk);
    });
    child.on('error', (error) => {
      stderr += safeMessage(error);
      if (!Number.isSafeInteger(child.pid)) {
        finish({
          exitCode: null,
          signal: null,
          stdout,
          stderr,
          spawnError: safeMessage(error),
        }, { spawnFailed: true });
      }
    });
    child.on('close', (exitCode, childSignal) => {
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail !== '') {
        stdout += stdoutTail;
        consumeStdoutLines(stdoutTail);
      }
      stderr += stderrDecoder.end();
      finish({
        exitCode: registrationError ? null : exitCode,
        signal: childSignal,
        stdout,
        stderr: registrationError
          ? `${stderr}${safeMessage(registrationError)}`
          : stderr,
        aborted,
        inputError,
        terminationReason,
      }, { exitObserved: true });
    });

    if (signal) {
      if (signal.aborted) terminate('external_abort');
      else signal.addEventListener('abort', () => terminate('external_abort'), { once: true });
    }
    child.stdin.on('error', (error) => {
      inputError = safeMessage(error);
      stderr += safeMessage(error);
      // A closed stdin pipe only proves that the transport is unavailable.
      // Terminate the child, but wait for its close event before recording exit.
      terminate('stdin_write_failed');
    });
    const ledgerDir = process.env.RELAY_COLLAB_PROCESS_TREE_LEDGER_DIR;
    const rootIdentity = process.env.RELAY_COLLAB_PROCESS_TREE_ROOT;
    const controllerGeneration =
      process.env.RELAY_COLLAB_PROCESS_TREE_CONTROLLER_GENERATION;
    if (ledgerDir && rootIdentity && controllerGeneration && child.pid) {
      registration = registerTree(child, {
        ledgerDir,
        rootIdentity,
        controllerGeneration,
        launchGeneration: randomUUID(),
        transport: 'stdio',
      }).then((value) => {
        registeredTree = value;
        return value;
      }).catch((error) => {
        registrationError = error;
        if (!terminationReason && !settled) {
          terminationReason = 'registration_failed';
          signalGroup('SIGTERM');
          killTimer = setTimeout(() => {
            if (!settled) signalGroup('SIGKILL');
          }, 250);
        }
        return null;
      });
    }
    if (typeof input === 'string' && input.length > 0) child.stdin.end(input);
    else child.stdin.end();
  });

const resolveCwd = async (cwd) => {
  const resolved = path.resolve(cwd);
  const actual = await realpath(resolved);
  const fileStat = await stat(actual);
  if (!fileStat.isDirectory()) throw new Error(`session cwd is not a directory: ${resolved}`);
  return actual;
};

const validateInput = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failure('invalid_request', 'invalid_request', 'turn input must be an object');
  }
  if (typeof input.turnId !== 'string' || input.turnId.trim() === '') {
    return failure('invalid_request', 'invalid_request', 'turn input requires turnId');
  }
  if (input.messages !== undefined && !Array.isArray(input.messages)) {
    return failure('invalid_request', 'invalid_request', 'turn input messages must be an array');
  }
  if (input.inputRefs !== undefined && !Array.isArray(input.inputRefs)) {
    return failure('invalid_request', 'invalid_request', 'turn input inputRefs must be an array');
  }
  if (Object.hasOwn(input, 'instructions')) {
    return failure(
      'invalid_request',
      'invalid_request',
      'turn input cannot carry instructions; only Relay-registered data fields are accepted',
    );
  }
  for (const [index, message] of (input.messages || []).entries()) {
    if (
      !message
      || typeof message !== 'object'
      || Array.isArray(message)
      || typeof message.body !== 'string'
    ) {
      return failure(
        'invalid_request',
        'invalid_request',
        `turn input messages[${index}] must contain a string body`,
      );
    }
  }
  return null;
};

const invalidateOfficialSession = (session) => {
  const historicalRef = session.officialRef || session.officialSessionSeed;
  if (!historicalRef) return;
  session.historyRefs ||= [];
  if (!session.historyRefs.includes(historicalRef)) {
    session.historyRefs.push(historicalRef);
  }
  session.rebuiltFrom = historicalRef;
  session.officialRef = null;
  session.officialSessionSeed = null;
};

const parseJsonLines = (stdout) => {
  const events = [];
  const errors = [];
  for (const [index, rawLine] of String(stdout || '').split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      events.push({ raw: JSON.parse(line), line: index + 1 });
    } catch {
      errors.push({ line: index + 1 });
    }
  }
  return { events, errors };
};

const eventText = (raw) => {
  if (typeof raw.result === 'string') return raw.result;
  if (typeof raw.text === 'string') return raw.text;
  if (typeof raw.content === 'string') return raw.content;
  if (typeof raw.item?.text === 'string') return raw.item.text;
  const content = raw.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((item) => item?.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('');
  }
  return '';
};

const classifyEvent = (raw, adapterId) => {
  const type = String(raw?.type || '').toLowerCase();
  const subtype = String(raw?.subtype || '').toLowerCase();
  if (
    type.includes('permission')
    || subtype.includes('permission')
    || raw?.permission_request
    || raw?.permission
  ) {
    const permission = raw.permission_request || raw.permission || raw;
    return {
      type: 'permission_request',
      data: {
        ...permission,
        officialRequestId:
          permission.request_id
          || permission.requestId
          || permission.id
          || raw.request_id
          || null,
      },
    };
  }
  const sessionRef = raw?.thread_id || raw?.session_id || raw?.sessionId || raw?.threadId;
  if (
    sessionRef
    && (
      ['thread.started', 'session.started', 'system'].includes(type)
      || subtype === 'init'
      || type.includes('session')
    )
  ) {
    return { type: 'session', data: { officialRef: sessionRef } };
  }
  if (adapterId === 'codex' && type === 'item.completed' && raw?.item?.type === 'agent_message') {
    return { type: 'result', data: { text: eventText(raw), final: true } };
  }
  if (type === 'result') {
    return {
      type: 'result',
      data: {
        text: eventText(raw),
        final: true,
        terminal: true,
        isError: raw.is_error === true || subtype === 'error',
        error: raw.error || raw.result || null,
      },
    };
  }
  if (
    type === 'assistant'
    || type === 'assistant.message'
    || (type === 'item.completed' && raw?.item?.type === 'assistant_message')
  ) {
    return { type: 'message', data: { text: eventText(raw) } };
  }
  if (
    ['turn.completed', 'turn.failed', 'done'].includes(type)
    || (type === 'result' && !raw?.is_error)
  ) {
    return {
      type: 'termination',
      data: {
        completed: type !== 'turn.failed',
        reason: type,
      },
    };
  }
  return { type: 'event', data: raw };
};

const normalizeEvents = (parsed, { turnId, adapterId }) => {
  const events = [];
  let officialRef = null;
  let result = null;
  let termination = null;
  const permissionRequests = [];
  let seq = 0;
  const pushEvent = (classified, entry) => {
    seq += 1;
    events.push({
      seq,
      turnId,
      type: classified.type,
      data: classified.data,
      rawType: entry.raw?.type || null,
      sourceLine: entry.line,
    });
  };
  for (const entry of parsed.events) {
    const classified = classifyEvent(entry.raw, adapterId);
    if (classified.type === 'session') {
      officialRef = classified.data.officialRef;
      delete classified.data.postgres;
    }
    if (classified.type === 'result' && classified.data.text) result = classified.data;
    if (classified.type === 'termination') termination = classified.data;
    if (classified.type === 'permission_request') permissionRequests.push(classified.data);
    pushEvent(classified, entry);
    if (classified.type === 'result' && classified.data.terminal === true) {
      termination = {
        completed: classified.data.isError !== true,
        reason: 'official_result',
      };
      pushEvent({ type: 'termination', data: termination }, entry);
    }
  }
  return { events, officialRef, result, termination, permissionRequests };
};

const extractVersion = (value) => {
  const text = String(value || '').trim();
  const semantic = text.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/);
  if (semantic) return semantic[0];
  const token = text.match(/[^\s()]+/);
  return token ? token[0] : null;
};

const authenticationStatus = (authentication) => {
  if (typeof authentication === 'string') return authentication.trim().toLowerCase();
  if (authentication && typeof authentication === 'object') {
    return String(authentication.status || '').trim().toLowerCase();
  }
  return '';
};

const effectiveConfigurationMatches = (configurations, model, effort) =>
  Array.isArray(configurations)
  && configurations.some(
    (configuration) =>
      configuration?.model === model
      && (configuration?.effort ?? null) === (effort ?? null)
      && typeof configuration?.evidenceRef === 'string'
      && configuration.evidenceRef.trim() !== '',
  );

const validateMeasuredProfile = (
  measured,
  { actualVersion, expectedTransport, supportsEffort },
) => {
  if (!measured || typeof measured !== 'object' || measured.ok !== true) {
    return 'measured provider verification was not proven';
  }
  if (measured.status !== 'ready' || measured.verified !== true) {
    return 'measured provider verification did not prove readiness';
  }
  if (!actualVersion) {
    return 'version verification did not expose a comparable current version';
  }
  const measuredVersion = extractVersion(measured.version || measured.versionOutput);
  if (measuredVersion !== actualVersion) {
    return 'measured provider version does not match the currently executed binary';
  }
  if (!['authenticated', 'ready', 'ok'].includes(authenticationStatus(measured.authentication))) {
    return 'measured provider verification did not prove current authentication';
  }
  if (
    expectedTransport
    && measured.transport !== expectedTransport
  ) {
    return `measured evidence transport ${measured.transport || '(missing)'} does not match ${expectedTransport}`;
  }
  if (typeof measured.evidenceRef !== 'string' || measured.evidenceRef.trim() === '') {
    return 'measured provider verification did not identify its evidence';
  }
  if (
    typeof measured.catalogEvidenceRef !== 'string'
    || measured.catalogEvidenceRef.trim() === ''
  ) {
    return 'model catalog evidence is missing';
  }
  if (
    !measured.modelEfforts
    || typeof measured.modelEfforts !== 'object'
    || Object.keys(measured.modelEfforts).length === 0
  ) {
    return 'model-specific effort mapping is missing';
  }
  if (
    typeof measured.defaultModel !== 'string'
    || !Object.hasOwn(measured.modelEfforts, measured.defaultModel)
  ) {
    return 'trusted effective default model is missing from the measured catalog';
  }
  const defaultEfforts = measured.modelEfforts[measured.defaultModel] || [];
  if (
    supportsEffort
    && (
      typeof measured.defaultEffort !== 'string'
      || !defaultEfforts.includes(measured.defaultEffort)
    )
  ) {
    return 'trusted effective default effort is missing from the model-supported effort map';
  }
  const defaultConfigurationEffort = supportsEffort ? measured.defaultEffort : null;
  if (
    !effectiveConfigurationMatches(
      measured.effectiveConfigurations,
      measured.defaultModel,
      defaultConfigurationEffort,
    )
  ) {
    return 'effective configuration evidence is missing for the trusted official default';
  }
  return null;
};

const capabilityFailure = (adapterId, message) =>
  failure(
    'capability_unavailable',
    'capability_unavailable',
    `${adapterId}: ${message}`,
  );

const unsupported = (adapterId, operation, message = 'operation is not supported by this official interface') =>
  failure(
    'unsupported',
    'unsupported',
    `${adapterId}.${operation}: ${message}`,
  );

const permissionDigest = (request) =>
  collabConstraintsDigest(request?.data?.action ?? request?.data ?? request);

const CAPABILITY_FAILURE_CODES = new Map([
  ['authentication_error', 'authentication'],
  ['authentication_failed', 'authentication'],
  ['oauth_org_not_allowed', 'authentication'],
  ['cloud_credential_error', 'authentication'],
  ['account_on_hold', 'authentication'],
  ['verification_required', 'authentication'],
  ['provider_credentials', 'authentication'],
  ['gateway_signin_required', 'authentication'],
  ['gateway_session_expired', 'authentication'],
  ['api_key_auth_disabled', 'authentication'],
  ['org_disabled_credential', 'authentication'],
  ['invalid_credential_header', 'authentication'],
  ['stored_login_refused', 'authentication'],
  ['model_not_found', 'model_configuration'],
]);

const CLAUDE_FAILURE_SUBTYPES = new Set([
  'error_during_execution',
  'error_max_turns',
  'error_max_budget_usd',
  'error_max_structured_output_retries',
]);

const CLAUDE_RESULT_API_ERROR_VALUES = new Set([
  'max_output_tokens',
  'dlp_request_denied',
  'claude_code_version_too_old',
  'safety_monitor_blocked',
  'hook_denied',
  'effort_requires_thinking',
  'advisor_incompatible',
  'tool_history_mismatch',
  'autocompact_thrashing',
  'pdf_too_large',
  'pdf_password_protected',
  'stored_login_refused',
  'media_removed',
  'no_response',
  'tls_untrusted_ca',
  'gateway_content_type',
  'connection_failed',
  'stream_idle_timeout',
  'computer_slept',
  'provider_credentials',
  'gateway_signin_required',
  'gateway_session_expired',
  'api_key_auth_disabled',
  'org_disabled_credential',
  'invalid_credential_header',
  'model_requires_usage_credits',
  'long_context_credits_required',
  'consent_unanswered',
  'no_allowed_fallback',
  'model_substitution_disabled',
  'field_not_granted',
  'usage_limit_reached',
  'empty_completion',
  'malformed_tool_use_exhausted',
  'unattended_start_limit',
  'unattended_start_unconfirmed',
  'network_edge_blocked',
]);

const MACHINE_IDENTIFIER_RE = /^[a-z][a-z0-9_]{0,63}$/;
const isRecord = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value, key) =>
  Object.prototype.hasOwnProperty.call(value, key);
const isSafeInteger = Number.isSafeInteger;
const isSafeNonNegativeInteger = (value) =>
  Number.isSafeInteger(value) && value >= 0;
const isNullableSafeInteger = (value) =>
  value === null || Number.isSafeInteger(value);
const isNullableString = (value) =>
  value === null || typeof value === 'string';
const isMachineIdentifier = (value) =>
  typeof value === 'string' && MACHINE_IDENTIFIER_RE.test(value);

const CLAUDE_SUCCESS_INTEGER_FIELDS = new Set([
  'ttft_ms',
  'ttft_stream_ms',
  'time_to_request_ms',
  'process_turn_index',
  'time_to_request_cpu_ms',
  'time_to_request_loop_lag_ms',
  'time_to_request_major_faults',
  'process_rss_mib_turn_start',
  'process_anon_mib_turn_start',
  'process_rss_mib_result',
  'process_anon_mib_result',
  'process_peak_rss_mib',
  'process_cpu_ms_between_turns',
  'process_wall_ms_between_turns',
  'process_cpu_ms_turn',
  'process_wall_ms_turn',
  'shell_cpu_ms_turn',
  'shell_cpu_ms_since_last_result',
  'shell_wall_ms_since_last_result',
  'process_cpu_ms_streaming',
  'process_wall_ms_streaming',
  'main_stream_count',
  'main_stream_event_count',
  'main_stream_chunk_count',
  'tool_pool_build_count',
  'tool_pool_build_lapsed_count',
  'tool_pool_moved_at_lapse_count',
  'tool_pool_limit_ms',
  'first_request_input_tokens',
  'first_request_cache_read_input_tokens',
  'first_content_frame_ms',
  'first_stream_post_ms',
  'first_stream_post_ack_ms',
  'first_stream_post_queue_wait_ms',
  'turn_start_control_requests_ms',
  'first_text_post_ms',
  'first_text_post_queue_wait_ms',
  'text_post_count',
  'text_post_gap_over_500ms_count',
  'text_post_flush_timer_max_late_ms',
  'time_to_request_from_spawn_ms',
]);

const CLAUDE_COMMON_INTEGER_FIELDS = new Set([
  'process_start_tuning',
  'process_start_purge_delay_ms',
  'queued_turn_count',
]);

const CLAUDE_PROCESS_TURN_STATE_FIELDS = new Set([
  'main_stream',
  'side_stream',
  'tool',
  'agent_tool',
  'first_event_wait',
  'before_first_request',
  'between_requests',
  'after_last_request',
]);

const CLAUDE_INPUT_ATTACHMENT_INTEGER_FIELDS = new Set([
  'slowest_producer_ms',
  'cpu_ms',
  'major_faults',
  'changed_files_reread',
  'setup_ms',
  'prompt_producers_ms',
  'ambient_start_ms',
  'ambient_wait_ms',
  'render_ms',
  'producers',
  'token_counts',
  'token_count_ms',
  'changed_files_read_ms',
]);

const CLAUDE_TOUCH_COMPARE_INTEGER_FIELDS = new Set([
  'same',
  'differs',
  'partial_view',
  'already_compared',
  'link_on_path',
  'leaf_link',
  'nlink',
  'not_regular',
  'oversize',
  'enoent',
  'other',
]);

const CLAUDE_DIFFERS_FILES_INTEGER_FIELDS = new Set([
  'size_under_25_kb',
  'size_25_to_50_kb',
  'size_50_to_256_kb',
  'size_over_256_kb',
  'hash_only',
]);

const safeIntegerFields = (value, fields) =>
  isRecord(value)
  && [...fields].every(
    (field) => value[field] === undefined || Number.isSafeInteger(value[field]),
  );

const requiredSafeIntegerFields = (value, fields) =>
  isRecord(value)
  && [...fields].every(
    (field) => hasOwn(value, field) && Number.isSafeInteger(value[field]),
  );

const optionalSafeIntegerMap = (value) =>
  value === undefined
  || (
    isRecord(value)
    && Object.values(value).every(Number.isSafeInteger)
  );

const optionalNestedSafeIntegerMap = (value) =>
  value === undefined
  || (
    isRecord(value)
    && Object.values(value).every(optionalSafeIntegerMap)
  );

const canonicalClaudeProcessTurnStates = (value) => {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return [...CLAUDE_PROCESS_TURN_STATE_FIELDS].every((field) =>
    value[field] === undefined
    || requiredSafeIntegerFields(
      value[field],
      ['cpu_ms', 'wall_ms', 'entries'],
    ));
};

const canonicalClaudeInputAttachmentsDetail = (value) => {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  if (value.slowest_producer !== undefined && typeof value.slowest_producer !== 'string') {
    return false;
  }
  if (!safeIntegerFields(value, CLAUDE_INPUT_ATTACHMENT_INTEGER_FIELDS)) {
    return false;
  }
  if (
    value.touch_compare !== undefined
    && !safeIntegerFields(value.touch_compare, CLAUDE_TOUCH_COMPARE_INTEGER_FIELDS)
  ) {
    return false;
  }
  if (
    value.differs_files !== undefined
    && !safeIntegerFields(value.differs_files, CLAUDE_DIFFERS_FILES_INTEGER_FIELDS)
  ) {
    return false;
  }
  return true;
};

const canonicalClaudeTimingDetail = (value, requiredFields, optionalFields = []) => {
  if (value === undefined) return true;
  if (!requiredSafeIntegerFields(value, requiredFields)) return false;
  return safeIntegerFields(value, optionalFields);
};

const canonicalClaudeGarbageCollections = (value) => {
  if (value === undefined) return true;
  if (!isRecord(value) || !hasOwn(value, 'to_first_result')) return false;
  const fields = ['eden', 'full', 'wall_ms'];
  const entry = (item) =>
    requiredSafeIntegerFields(item, fields)
    && safeIntegerFields(item, ['heap_after_mib']);
  if (!entry(value.to_first_result)) return false;
  return value.to_first_message === undefined || entry(value.to_first_message);
};

const canonicalClaudeSubagentStats = (value) => {
  if (value === undefined) return true;
  if (
    !requiredSafeIntegerFields(
      value,
      [
        'spawned',
        'started_in_background',
        'max_depth',
        'spawned_by_subagents',
        'completed',
        'failed',
      ],
    )
    || !requiredSafeIntegerFields(
      value.requested,
      ['background', 'foreground', 'unset'],
    )
    || !safeIntegerFields(value.by_type, Object.keys(value.by_type || {}))
    || !requiredSafeIntegerFields(
      value.killed,
      ['parent', 'user', 'system'],
    )
    || !requiredSafeIntegerFields(
      value.refused,
      ['depth_limit', 'concurrency_limit', 'budget'],
    )
  ) {
    return false;
  }
  return true;
};

const canonicalClaudeSuccessTimings = (raw) => {
  if (
    !safeIntegerFields(raw, CLAUDE_SUCCESS_INTEGER_FIELDS)
    || !optionalSafeIntegerMap(raw.time_to_request_phases_ms)
    || !optionalSafeIntegerMap(raw.handoff_intake_phases_ms)
    || !optionalSafeIntegerMap(raw.frame_intake_phases_ms)
    || !optionalSafeIntegerMap(raw.turn_start_phases_ms)
    || !optionalNestedSafeIntegerMap(raw.process_turn_threads)
    || !canonicalClaudeProcessTurnStates(raw.process_turn_states)
    || !canonicalClaudeInputAttachmentsDetail(raw.input_attachments_detail)
    || !canonicalClaudeTimingDetail(
      raw.resume_store_confirm_detail,
      ['write_ms', 'ahead_ms', 'post_ms', 'other_ms', 'posts', 'failed_posts', 'rows_ahead', 'rows'],
    )
    || !canonicalClaudeTimingDetail(
      raw.tool_schema_build_detail,
      ['betas_ms', 'waits_ms', 'placement_ms', 'render_ms', 'after_ms', 'other_ms'],
      ['tools', 'new_schemas'],
    )
    || !canonicalClaudeTimingDetail(
      raw.message_normalization_detail,
      ['before_ms', 'normalize_ms', 'images_ms', 'post_process_ms', 'after_ms', 'other_ms'],
      ['messages', 'wire_messages'],
    )
    || !canonicalClaudeTimingDetail(
      raw.request_build_detail,
      ['records_ms', 'system_ms', 'headers_ms', 'cache_break_record_ms', 'plans_ms', 'retry_setup_ms', 'sent_build_ms', 'record_attempt_ms', 'other_ms'],
      ['sent_build_safety_context_ms', 'sent_build_cache_breakpoints_ms', 'sent_build_surrogate_scan_ms'],
    )
  ) {
    return false;
  }
  return true;
};

const firstAllowlistedCapabilityCode = (...values) => {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const category = CAPABILITY_FAILURE_CODES.get(value);
    if (category) return { category, code: value };
  }
  return null;
};

const canonicalClaudeUsage = (usage) => {
  if (
    !isRecord(usage)
    || !isSafeInteger(usage.input_tokens)
    || !isSafeInteger(usage.output_tokens)
    || !isNullableSafeInteger(usage.cache_creation_input_tokens)
    || !isNullableSafeInteger(usage.cache_read_input_tokens)
    || !(
      usage.cache_creation === null
      || (
        isRecord(usage.cache_creation)
        && isSafeInteger(usage.cache_creation.ephemeral_1h_input_tokens)
        && isSafeInteger(usage.cache_creation.ephemeral_5m_input_tokens)
      )
    )
    || !(
      usage.server_tool_use === null
      || (
        isRecord(usage.server_tool_use)
        && isSafeInteger(usage.server_tool_use.web_search_requests)
        && isSafeInteger(usage.server_tool_use.web_fetch_requests)
      )
    )
    || !isNullableString(usage.service_tier)
  ) {
    return false;
  }
  if (
    usage.inference_geo !== undefined
    && !isNullableString(usage.inference_geo)
  ) {
    return false;
  }
  if (
    usage.speed !== undefined
    && !isNullableString(usage.speed)
  ) {
    return false;
  }
  if (
    usage.output_tokens_details !== undefined
    && !(
      usage.output_tokens_details === null
      || (
        isRecord(usage.output_tokens_details)
        && (
          usage.output_tokens_details.thinking_tokens === undefined
          || isSafeInteger(usage.output_tokens_details.thinking_tokens)
        )
      )
    )
  ) {
    return false;
  }
  return true;
};

const canonicalClaudeModelUsage = (modelUsage) => {
  if (!isRecord(modelUsage)) return false;
  for (const usage of Object.values(modelUsage)) {
    if (
      !isRecord(usage)
      || !isSafeInteger(usage.inputTokens)
      || !isSafeInteger(usage.outputTokens)
      || !isSafeInteger(usage.cacheReadInputTokens)
      || !isSafeInteger(usage.cacheCreationInputTokens)
      || !isSafeInteger(usage.webSearchRequests)
      || !Number.isFinite(usage.costUSD)
      || !isSafeInteger(usage.contextWindow)
      || !isSafeInteger(usage.maxOutputTokens)
    ) {
      return false;
    }
    if (
      usage.thinkingTokens !== undefined
      && !isSafeInteger(usage.thinkingTokens)
    ) {
      return false;
    }
    if (
      usage.cacheCreationEphemeral5mInputTokens !== undefined
      && !isSafeInteger(usage.cacheCreationEphemeral5mInputTokens)
    ) {
      return false;
    }
    if (
      usage.cacheCreationEphemeral1hInputTokens !== undefined
      && !isSafeInteger(usage.cacheCreationEphemeral1hInputTokens)
    ) {
      return false;
    }
    if (
      usage.canonicalModel !== undefined
      && typeof usage.canonicalModel !== 'string'
    ) {
      return false;
    }
    if (
      usage.provider !== undefined
      && typeof usage.provider !== 'string'
    ) {
      return false;
    }
    if (
      usage.costBasis !== undefined
      && !['list', 'managed', 'unknown'].includes(usage.costBasis)
    ) {
      return false;
    }
  }
  return true;
};

const canonicalClaudePermissionDenial = (denial) =>
  isRecord(denial)
  && typeof denial.tool_name === 'string'
  && typeof denial.tool_use_id === 'string'
  && isRecord(denial.tool_input);

const canonicalClaudeDeferredToolUse = (tool) =>
  isRecord(tool)
  && typeof tool.id === 'string'
  && typeof tool.name === 'string'
  && isRecord(tool.input);

const canonicalClaudeRunnerExit = (runner) =>
  isRecord(runner)
  && (runner.phase === 'setup' || runner.phase === 'run')
  && (runner.exit_code === undefined || isNullableSafeInteger(runner.exit_code))
  && (runner.signal === undefined || isNullableString(runner.signal));

const canonicalClaudeResult = (raw, expectedSessionId) => {
  if (!isRecord(raw) || raw.type !== 'result') return null;
  const success = raw.subtype === 'success';
  const failure = CLAUDE_FAILURE_SUBTYPES.has(raw.subtype);
  if (!success && !failure) return null;
  if (
    typeof raw.session_id !== 'string'
    || raw.session_id.trim() === ''
    || raw.session_id !== expectedSessionId
  ) {
    return null;
  }
  if (
    typeof raw.uuid !== 'string'
    || raw.uuid.trim() === ''
    || typeof raw.is_error !== 'boolean'
    || !isSafeInteger(raw.duration_ms)
    || !isSafeInteger(raw.duration_api_ms)
    || !isSafeInteger(raw.num_turns)
    || !(raw.stop_reason === null || typeof raw.stop_reason === 'string')
    || !Number.isFinite(raw.total_cost_usd)
    || !canonicalClaudeUsage(raw.usage)
    || !canonicalClaudeModelUsage(raw.modelUsage)
    || (
      raw.model_usage_since_last_result !== undefined
      && !canonicalClaudeModelUsage(raw.model_usage_since_last_result)
    )
    || !Array.isArray(raw.permission_denials)
    || !raw.permission_denials.every(canonicalClaudePermissionDenial)
    || !safeIntegerFields(raw, CLAUDE_COMMON_INTEGER_FIELDS)
    || !canonicalClaudeGarbageCollections(raw.process_garbage_collections)
    || !canonicalClaudeSubagentStats(raw.subagent_stats)
  ) {
    return null;
  }
  if (
    raw.result_index !== undefined
    && !isSafeNonNegativeInteger(raw.result_index)
  ) {
    return null;
  }
  if (
    raw.safety_stops !== undefined
    && !isSafeNonNegativeInteger(raw.safety_stops)
  ) {
    return null;
  }
  // Claude 2.1.325 strips keys not declared by the selected result variant.
  if (success) {
    if (
      typeof raw.result !== 'string'
      || !canonicalClaudeSuccessTimings(raw)
      || (raw.deferred_tool_use !== undefined && !canonicalClaudeDeferredToolUse(raw.deferred_tool_use))
      || (raw.api_error_code !== undefined && !isMachineIdentifier(raw.api_error_code))
      || (raw.api_error_type !== undefined && !isMachineIdentifier(raw.api_error_type))
      || (raw.api_error_status !== undefined && !isNullableSafeInteger(raw.api_error_status))
    ) {
      return null;
    }
  } else if (
    !Array.isArray(raw.errors)
    || !raw.errors.every((value) => typeof value === 'string')
    || (raw.runner_exit !== undefined && !canonicalClaudeRunnerExit(raw.runner_exit))
  ) {
    return null;
  }
  if (
    raw.origin !== undefined
    && (!isRecord(raw.origin) || typeof raw.origin.kind !== 'string')
  ) {
    return null;
  }
  if (
    raw.user_message_uuid !== undefined
    && (
      typeof raw.user_message_uuid !== 'string'
      || raw.user_message_uuid.trim() === ''
    )
  ) {
    return null;
  }
  if (
    raw.user_message_uuids !== undefined
    && (
      !Array.isArray(raw.user_message_uuids)
      || raw.user_message_uuids.some(
        (value) => typeof value !== 'string' || value.trim() === '',
      )
    )
  ) {
    return null;
  }
  return {
    apiError:
      success && CLAUDE_RESULT_API_ERROR_VALUES.has(raw.api_error)
        ? raw.api_error
        : undefined,
    apiErrorCode: success ? raw.api_error_code : undefined,
    apiErrorType: success ? raw.api_error_type : undefined,
    isError: failure || raw.is_error === true,
    originKind: raw.origin?.kind,
    parentToolUseId: raw.parent_tool_use_id ?? null,
    resultIndex:
      Number.isSafeInteger(raw.result_index) ? raw.result_index : null,
    subtype: raw.subtype,
    raw,
  };
};

const canonicalClaudeCurrentResult = (parsed, context = {}) => {
  for (const entry of parsed?.events || []) {
    const result = canonicalClaudeResult(entry.raw, context.sessionId);
    if (!result) continue;
    if (result.resultIndex !== null && result.resultIndex !== 0) continue;
    if (result.parentToolUseId !== null) continue;
    if (result.originKind !== undefined && result.originKind !== 'human') continue;
    return result;
  }
  return null;
};

const claudeCurrentTurnCapabilityFailure = (current) => {
  if (!current?.isError) return null;
  const evidence = firstAllowlistedCapabilityCode(
    current.apiError,
    current.apiErrorCode,
    current.apiErrorType,
  );
  return evidence
    ? {
        ...evidence,
        source: 'result',
        resultIndex: current.resultIndex,
        subtype: current.subtype,
      }
    : null;
};

const codexCurrentTurnCapabilityFailure = () => {
  // codex exec 0.176 ThreadErrorEvent exposes only a human-readable message.
  return null;
};

const kimiCurrentTurnCapabilityFailure = () => {
  // Kimi Code 2.9.1 stream-json has role records but no auth machine code.
  return null;
};

const currentStructuredCapabilityFailure = (
  adapterId,
  parsed,
  context = {},
  selectedClaudeResult = null,
) => {
  if (adapterId === 'claude-code') {
    return claudeCurrentTurnCapabilityFailure(selectedClaudeResult);
  }
  if (adapterId === 'codex') {
    return codexCurrentTurnCapabilityFailure(parsed, context);
  }
  if (adapterId === 'kimi-code') {
    return kimiCurrentTurnCapabilityFailure(parsed, context);
  }
  return null;
};

const adapterFailureFromProcess = (adapterId, invocation, response) => {
  const text = `${response.stderr || ''}\n${response.stdout || ''}`;
  if (/429|rate.?limit|quota|token plan exhaustion/i.test(text)) {
    return capabilityFailure(adapterId, 'official provider reported a rate limit or exhausted quota');
  }
  if (/(?:^|\n)\s*no (?:models?|providers?) configured\s*\.?\s*(?=\n|$)/i.test(text)) {
    return capabilityFailure(adapterId, 'official provider authentication or model configuration is unavailable');
  }
  return failure(
    'error',
    'turn_failed',
    `${adapterId} exited without a successful current-turn result`,
    {
      exitCode: response.exitCode,
      signal: response.signal,
      stderr: String(response.stderr || '').slice(0, 2000),
      audit: invocation.audit,
    },
  );
};

const selectCommandEvidence = (candidates) => {
  const selected = candidates.find(
    ([, value]) => value !== undefined && value !== null,
  );
  return selected
    ? { source: selected[0], value: selected[1] }
    : { source: null, value: null };
};

const commandInputEvidence = (response = {}) => {
  const termination =
    response.termination && typeof response.termination === 'object'
      ? response.termination
      : {};
  const inputError = selectCommandEvidence([
    ['response.inputError', response.inputError],
    ['response.termination.inputError', termination.inputError],
  ]);
  const terminationReason = selectCommandEvidence([
    ['response.termination.terminationReason', termination.terminationReason],
    ['response.terminationReason', response.terminationReason],
  ]);
  const normalizedInputError = inputError.value === null
    ? null
    : safeMessage(inputError.value) || 'stdin_error';
  const normalizedTerminationReason = terminationReason.value === null
    ? null
    : safeMessage(terminationReason.value) || 'unknown_termination_reason';
  const failed =
    normalizedInputError !== null
    || normalizedTerminationReason === 'stdin_write_failed';
  return {
    failed,
    inputError: normalizedInputError,
    terminationReason:
      normalizedTerminationReason
      || (failed ? 'stdin_write_failed' : null),
    sources: {
      inputError: inputError.source,
      terminationReason: terminationReason.source,
    },
  };
};

const createCliAdapterInternal = (spec, officialAuthority = null) => {
  if (!spec || typeof spec !== 'object') throw new TypeError('adapter spec is required');
  const adapterId = String(spec.adapterId || '');
  if (!adapterId) throw new Error('adapterId is required');
  const binary = String(spec.binary || '');
  if (!binary) throw new Error(`${adapterId}: binary is required`);
  const runCommand = spec.runCommand || defaultCommandRunner;
  const transport = spec.transport || spec.profile?.transport || null;
  const configuredOperations =
    spec.profile?.operations
    || spec.operations
    || [...ADAPTER_OPERATIONS];
  let capabilityResult = collabAdapterCapability(adapterId, spec.profile, {
    version: spec.version,
    evidenceRef: spec.evidenceRef,
    operations: configuredOperations,
    supportsEffort: spec.supportsEffort,
    efforts: spec.efforts,
    transport,
  });
  let capability = capabilityResult.ok ? capabilityResult.capability : null;
  let capabilityError = capabilityResult.ok ? null : capabilityResult.receipt;
  let currentProfile = { ...(spec.profile || {}) };
  const officialPermissions = new WeakMap();
  const officialPermissionEvents = new WeakMap();
  const officialPermissionKey = (runId, officialRequestId) =>
    JSON.stringify([runId ?? null, officialRequestId]);
  const officialPermissionsFor = (session) => {
    let permissions = officialPermissions.get(session);
    if (!permissions) {
      permissions = new Map();
      officialPermissions.set(session, permissions);
    }
    return permissions;
  };

  const profileStatus = () => currentProfile.status || 'ready';
  const revokeCapability = (reason) => {
    currentProfile = {
      ...currentProfile,
      status: 'capability_unavailable',
      verified: false,
      message: reason,
    };
    capability = capability
      ? {
          ...capability,
          verified: false,
          operations: ['probe'],
        }
      : null;
    capabilityError = capabilityFailure(adapterId, reason);
  };
  const bindingDigest = (binding) =>
    collabConstraintsDigest({
      adapterId: binding.adapterId,
      version: binding.version,
      evidenceRef: binding.evidenceRef,
      configurationEvidenceRef: binding.configurationEvidenceRef || null,
      transport: binding.transport || null,
      model: binding.model || null,
      effort: binding.effort || null,
    });
  const currentCapabilityBinding = (model, effort) => {
    const effectiveConfiguration = capability?.effectiveConfigurations?.find(
      (configuration) =>
        configuration.model === (model || null)
        && (configuration.effort ?? null) === (effort || null),
    );
    const binding = {
      adapterId,
      version: capability?.version || 'unknown',
      evidenceRef: capability?.evidenceRef || null,
      configurationEvidenceRef:
        effectiveConfiguration?.evidenceRef
        || capability?.configurationEvidenceRef
        || null,
      transport: capability?.transport || transport,
      model: model || null,
      effort: effort || null,
    };
    binding.configurationDigest = bindingDigest(binding);
    return binding;
  };
  const sessionBindingError = (session) => {
    if (!capability || capability.verified !== true) {
      return capabilityFailure(adapterId, 'verified capability is not available');
    }
    const binding = session?.capabilityBinding;
    if (!binding) {
      return failure(
        'invalid_request',
        'capability_binding_changed',
        'managed session is not bound to the current adapter capability and configuration',
      );
    }
    const expected = currentCapabilityBinding(
      session.model,
      session.effort,
    );
    if (
      binding.adapterId !== expected.adapterId
      || binding.version !== expected.version
      || binding.evidenceRef !== expected.evidenceRef
      || binding.configurationEvidenceRef !== expected.configurationEvidenceRef
      || (binding.transport || null) !== (expected.transport || null)
      || binding.configurationDigest !== expected.configurationDigest
    ) {
      return failure(
        'invalid_request',
        'capability_binding_changed',
        'managed session capability, version, evidence, or configuration changed',
      );
    }
    return null;
  };
  const resolveSessionConfiguration = (context) => {
    const requestedModel = context.model || null;
    const requestedEffort = context.effort || null;
    if (requestedEffort && capability.supportsEffort !== true) {
      return capabilityFailure(adapterId, 'effort is not supported by this profile');
    }
    const model = requestedModel || capability.defaultModel || null;
    if (!model) {
      return capabilityFailure(
        adapterId,
        'model is not specified and no trusted effective default model is available',
      );
    }
    if (!capability.models || !capability.models.includes(model)) {
      return capabilityFailure(adapterId, `model is not in the measured profile enum: ${model}`);
    }
    let effort = requestedEffort;
    if (capability.supportsEffort === true && !effort) {
      if (model === capability.defaultModel && capability.defaultEffort) {
        effort = capability.defaultEffort;
      } else {
        return capabilityFailure(
          adapterId,
          'effort is not specified and this model has no trusted effective default',
        );
      }
    }
    if (capability.supportsEffort !== true) effort = null;
    if (effort) {
      const efforts = capability.modelEfforts?.[model] || capability.efforts || [];
      if (!efforts.includes(effort)) {
        return capabilityFailure(
          adapterId,
          `effort is not supported by model ${model}: ${effort}`,
        );
      }
      if (
        Array.isArray(capability.effectiveConfigurations)
        && !effectiveConfigurationMatches(capability.effectiveConfigurations, model, effort)
      ) {
        return capabilityFailure(
          adapterId,
          `effective configuration was not measured for model ${model} at ${effort}`,
        );
      }
    } else if (
      Array.isArray(capability.effectiveConfigurations)
      && capability.effectiveConfigurations.length > 0
      && !effectiveConfigurationMatches(capability.effectiveConfigurations, model, null)
    ) {
      return capabilityFailure(
        adapterId,
        `effective configuration was not measured for model ${model}`,
      );
    }
    const effectiveConfiguration = capability.effectiveConfigurations?.find(
      (configuration) =>
        configuration.model === model
        && (configuration.effort ?? null) === (effort ?? null),
    );
    return {
      ok: true,
      configuration: {
        model,
        effort,
        modelSource: requestedModel ? 'requested' : 'official_default',
        effortSource: requestedEffort ? 'requested' : 'official_default',
        evidenceRef: effectiveConfiguration?.evidenceRef || null,
      },
    };
  };
  const adapter = {
    adapterId,
    ...(spec.fenceCustody ? { fenceCustody: spec.fenceCustody } : {}),
    binary,
    getCapability: () => (capability ? structuredClone(capability) : null),
    getCapabilityError: () => capabilityError,

    async probe(input = {}) {
      const runVerification = input?.runVerification === true;
      const env = minimalAdapterEnvironment(spec.env);
      const argv = [binary, '--version'];
      const cwd = spec.cwd || process.cwd();
      let response = {
        exitCode: 0,
        signal: null,
        stdout: capability?.version || '',
        stderr: '',
      };
      let executed = false;
      if (profileStatus() === 'ready' || runVerification) {
        // A version probe runs the configured executable too. A profile or
        // user-supplied argv cannot authorize an unsandboxed child process.
        if (!spec.runCommand) {
          return {
            ...failure('capability_unavailable', 'execution_guard_required', 'a trusted probe launcher is required'),
            audit: { executed: false },
          };
        }
        executed = true;
        try {
          response = await runCommand({
            binary,
            args: ['--version'],
            argv,
            cwd,
            env,
            input: null,
            signal: null,
            audit: {
              argv,
              cwd,
              env,
              inputSha256: null,
            },
          });
        } catch (error) {
          response = {
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: safeMessage(error),
          };
        }
      }
      const inputEvidence = commandInputEvidence(response);
      const audit = {
        argv,
        cwd,
        env,
        executed,
        exitCode: response.exitCode,
        signal: response.signal,
        stdout: String(response.stdout || '').trim().slice(0, 500),
        stderr: String(response.stderr || '').trim().slice(0, 500),
        inputError: inputEvidence.inputError,
        terminationReason: inputEvidence.terminationReason,
        inputEvidenceSources: inputEvidence.sources,
      };
      if (runVerification) {
        if (typeof spec.probeVerifier !== 'function') {
          const reason = 'no measured provider verifier is configured';
          revokeCapability(reason);
          return {
            ...capabilityFailure(adapterId, reason),
            capability,
            audit,
          };
        }
        if (
          response.exitCode !== 0
          || inputEvidence.failed
          || !String(response.stdout || '').trim()
        ) {
          const reason = 'version verification did not produce successful evidence';
          revokeCapability(reason);
          return {
            ...capabilityFailure(adapterId, reason),
            capability,
            audit,
          };
        }
        const versionOutput = String(response.stdout || '').trim();
        let verified;
        try {
          verified = await spec.probeVerifier({
            versionOutput,
            profile: input.profile || {},
          });
        } catch (error) {
          const reason = `measured provider verification failed: ${safeMessage(error)}`;
          revokeCapability(reason);
          return {
            ...capabilityFailure(adapterId, reason),
            capability,
            audit,
          };
        }
        const actualVersion = extractVersion(versionOutput);
        const measurementError = validateMeasuredProfile(verified, {
          actualVersion,
          expectedTransport: transport,
          supportsEffort: verified?.supportsEffort ?? currentProfile.supportsEffort ?? spec.supportsEffort,
        });
        if (measurementError) {
          revokeCapability(measurementError);
          return {
            ...capabilityFailure(adapterId, measurementError),
            capability,
            audit,
          };
        }
        if (
          capability?.verified === true
          && actualVersion !== capability.version
          && verified.evidenceRef === capability.evidenceRef
        ) {
          const reason =
            'official version changed and the previous capability evidence cannot be reused';
          revokeCapability(reason);
          return {
            ...capabilityFailure(adapterId, reason),
            capability,
            audit,
          };
        }
        currentProfile = {
          ...currentProfile,
          ...verified,
          adapterId,
          version: actualVersion,
          transport: transport || verified.transport,
          status: 'ready',
          verified: true,
        };
        capabilityResult = collabAdapterCapability(adapterId, currentProfile, {
          version: actualVersion,
          evidenceRef: verified.evidenceRef,
          operations: configuredOperations,
          supportsEffort: spec.supportsEffort,
          efforts: spec.efforts,
          transport,
        });
        capability = capabilityResult.ok ? capabilityResult.capability : null;
        capabilityError = capabilityResult.ok ? null : capabilityResult.receipt;
        if (!capability) {
          const reason =
            capabilityError?.error?.message || 'measured capability profile is invalid';
          revokeCapability(reason);
          return {
            ...failure(
              'unsupported',
              capabilityError?.code || 'invalid_capability',
              reason,
            ),
            capability,
            audit,
          };
        }
      }
      if (!capability) {
        return {
          ...failure(
            'unsupported',
            capabilityError?.code || 'invalid_capability',
            capabilityError?.error?.message || capabilityError?.message || 'capability validation failed',
          ),
          receipt: capabilityError,
          audit,
        };
      }
      if (profileStatus() !== 'ready' || capability.verified !== true) {
        return {
          ...capabilityFailure(
            adapterId,
            currentProfile.message
              || (currentProfile.authentication === 'missing_provider'
                ? 'provider/default model is not configured'
                : 'P0 evidence is insufficient for a real turn'),
          ),
          capability,
          audit,
        };
      }
      if (response.exitCode !== 0 || inputEvidence.failed) {
        const reason = `version probe failed: ${response.stderr || response.stdout}`;
        revokeCapability(reason);
        return {
          ...capabilityFailure(adapterId, reason),
          capability,
          audit,
        };
      }
      const actualVersion = extractVersion(response.stdout);
      if (capability.version !== 'unknown' && actualVersion !== capability.version) {
        const reason = 'version evidence does not match the declared profile';
        revokeCapability(reason);
        return {
          ...capabilityFailure(adapterId, reason),
          capability,
          audit,
        };
      }
      return {
        ...success('ready', { capability, audit }),
      };
    },

    async openSession(context = {}) {
      if (!capability) {
        return unsupported(adapterId, 'openSession', 'adapter capability is invalid');
      }
      if (capability.verified !== true || profileStatus() !== 'ready') {
        return capabilityFailure(
          adapterId,
          context.model
            ? `verified capability is not available for requested model ${context.model}`
            : 'verified capability is not available',
        );
      }
      if (typeof context.participantId !== 'string' || typeof context.role !== 'string') {
        return failure('invalid_request', 'invalid_request', 'openSession requires participantId and role');
      }
      if (!context.cwd) {
        return failure('invalid_request', 'invalid_request', 'openSession requires cwd');
      }
      let cwd;
      try {
        cwd = await resolveCwd(context.cwd);
      } catch (error) {
        return failure('invalid_request', 'invalid_request', safeMessage(error));
      }
      const resolvedConfiguration = resolveSessionConfiguration(context);
      if (!resolvedConfiguration.ok) return resolvedConfiguration;
      if (!spec.runCommand) {
        const verified = await validateCollabExecutionFenceHandle(context.executionFence, {
          workspaceRoot: cwd,
          writeScope: context.writeScope,
          userId: context.userId,
          grantVersion: context.grantVersion,
        });
        if (!verified.ok) return failure('capability_unavailable', 'execution_guard_required', verified.message);
      }
      let executionFence = null;
      if (spec.requiresExecutionFence !== false) {
        const candidate = context.executionFence;
        if (
          !candidate
          || candidate.verified !== true
          || typeof candidate.wrapInvocation !== 'function'
          || typeof candidate.workspaceRoot !== 'string'
          || !Array.isArray(candidate.writeScope)
          || !Array.isArray(context.writeScope)
        ) {
          return capabilityFailure(adapterId, 'a verified execution fence and writeScope are required');
        }
        const fenceRoot = await realpath(candidate.workspaceRoot).catch(() => null);
        if (fenceRoot !== cwd) {
          return capabilityFailure(adapterId, 'execution fence root does not match the managed cwd');
        }
        if (collabConstraintsDigest(candidate.writeScope) !== collabConstraintsDigest(context.writeScope)) {
          return failure(
            'invalid_request',
            'write_scope_changed',
            'execution fence writeScope does not match the managed session',
          );
        }
        if (
          context.userId !== undefined
          && candidate.userId !== undefined
          && context.userId !== candidate.userId
        ) {
          return failure(
            'user_constraint_violation',
            'user_constraint_violation',
            'execution fence user does not match the managed session',
          );
        }
        if (
          context.grantVersion !== undefined
          && candidate.grantVersion !== undefined
          && context.grantVersion !== candidate.grantVersion
        ) {
          return failure(
            'paused',
            'grant_version_changed',
            'execution fence grantVersion does not match the managed session',
          );
        }
        executionFence = candidate;
      }
      const sessionId = context.sessionId || context.relaySessionId || null;
      const normalizedSessionId = sessionId && spec.normalizeSessionId
        ? spec.normalizeSessionId(sessionId)
        : sessionId;
      if (sessionId && !normalizedSessionId) {
        return failure('invalid_request', 'invalid_request', 'sessionId is invalid for this official interface');
      }
      const officialRef = context.officialRef || context.sessionRef || null;
      const normalizedOfficialRef = officialRef && spec.normalizeSessionId
        ? spec.normalizeSessionId(officialRef)
        : officialRef;
      if (officialRef && !normalizedOfficialRef) {
        return failure('invalid_request', 'invalid_request', 'officialRef is invalid for this official interface');
      }
      const configuration = resolvedConfiguration.configuration;
      const capabilityBinding = currentCapabilityBinding(
        configuration.model,
        configuration.effort,
      );
      const session = {
        adapterId,
        runId: context.runId || null,
        relaySessionId: normalizedSessionId || null,
        officialSessionSeed: normalizedSessionId || null,
        officialRef: normalizedOfficialRef,
        cwd,
        participantId: context.participantId,
        role: context.role,
        model: configuration.model,
        effort: configuration.effort,
        configurationSource: {
          model: configuration.modelSource,
          effort: configuration.effortSource,
          evidenceRef: configuration.evidenceRef,
        },
        capabilityBinding,
        writeScope: [...(context.writeScope || [])],
        executionFence,
        userId: context.userId || executionFence?.userId || null,
        grantVersion: context.grantVersion || executionFence?.grantVersion || null,
        historyRefs: [],
        rebuiltFrom: null,
        permissionApprovals: Array.isArray(context.permissionApprovals)
          ? context.permissionApprovals
              .filter((approval) =>
                approval
                && typeof approval.approvalId === 'string'
                && typeof approval.turnId === 'string'
                && typeof approval.actionDigest === 'string'
                && Number.isInteger(approval.grantVersion)
                && Number.isFinite(approval.expiresAt)
                && typeof approval.userId === 'string')
              .map((approval) => structuredClone(approval))
          : [],
        permissionApprovalConsumer:
          typeof context.permissionApprovalConsumer === 'function'
            ? context.permissionApprovalConsumer
            : null,
        status: 'ready',
        closed: false,
        activeTurn: null,
        turns: [],
        audit: [],
      };
      return success('ready', { session });
    },

    async resumeSession(session, expected = {}) {
      if (!session || session.adapterId !== adapterId) {
        return failure('invalid_request', 'invalid_request', 'session belongs to another adapter');
      }
      if (capability?.verified !== true || profileStatus() !== 'ready') {
        return capabilityFailure(adapterId, 'verified capability is not available');
      }
      if (session.closed === true) {
        return failure('invalid_request', 'invalid_request', 'session is closed');
      }
      for (const key of ['participantId', 'role', 'model', 'effort', 'userId', 'grantVersion']) {
        if (expected[key] !== undefined && expected[key] !== session[key]) {
          return failure(
            'invalid_request',
            'configuration_mismatch',
            `${key} does not match the managed session`,
          );
        }
      }
      if (
        expected.writeScope !== undefined
        && (
          !Array.isArray(expected.writeScope)
          || collabConstraintsDigest(expected.writeScope) !== collabConstraintsDigest(session.writeScope)
        )
      ) {
        return failure(
          'invalid_request',
          'configuration_mismatch',
          'writeScope does not match the managed session',
        );
      }
      if (expected.cwd) {
        const actual = await resolveCwd(expected.cwd).catch(() => null);
        if (actual !== session.cwd) {
          return failure('invalid_request', 'configuration_mismatch', 'cwd does not match the managed session');
        }
      }
      if (expected.executionFence) {
        session.executionFence = expected.executionFence;
      }
      const bindingError = sessionBindingError(session);
      if (bindingError) {
        invalidateOfficialSession(session);
        return {
          ...bindingError,
          session,
        };
      }
      if (spec.nativeResumeAvailable === false) {
        invalidateOfficialSession(session);
        return success('rebuild_required', {
          mode: 'rebuild',
          reason: 'native resume is explicitly unavailable for this official interface',
          session,
        });
      }
      if (!session.officialRef) {
        invalidateOfficialSession(session);
        session.rebuiltFrom ||= session.historyRefs?.at(-1) || null;
        return success('rebuild_required', {
          mode: 'rebuild',
          reason: 'native official session reference is unavailable',
          session,
        });
      }
      session.historyMode = 'native_pending';
      session.resumeIntent = {
        ...session.capabilityBinding,
        officialRef: session.officialRef,
        preparedAt: new Date().toISOString(),
      };
      return success('resume_required', {
        mode: 'native',
        officialRef: session.officialRef,
        binding: session.capabilityBinding,
        session,
        reason: 'native resume is prepared but no official continuation event has been observed',
      });
    },

    startTurn: guardTurnStart(failure, async (session, input) => {
      const inputError = validateInput(input);
      if (inputError) return inputError;
      if (!session || session.adapterId !== adapterId || session.closed === true) {
        if (session?.effort && capability?.supportsEffort !== true) {
          return capabilityFailure(adapterId, 'effort is not supported by this profile');
        }
        if (capability?.verified !== true || profileStatus() !== 'ready') {
          return capabilityFailure(adapterId, 'verified capability is not available');
        }
        return failure('invalid_request', 'invalid_request', 'managed session is missing or closed');
      }
      if (session.activeTurn) {
        return failure('invalid_request', 'turn_in_progress', 'session already has an active turn');
      }
      if (input.role !== undefined && input.role !== session.role) {
        return failure(
          'user_constraint_violation',
          'user_constraint_violation',
          'turn input cannot override the managed role',
        );
      }
      if (session.effort && capability?.supportsEffort !== true) {
        return capabilityFailure(adapterId, 'effort is not supported by this profile');
      }
      if (capability?.verified !== true || profileStatus() !== 'ready') {
        return capabilityFailure(adapterId, 'verified capability is not available');
      }
      const bindingError = sessionBindingError(session);
      if (bindingError) return bindingError;
      if (session.model && (!capability.models || !capability.models.includes(session.model))) {
        return capabilityFailure(adapterId, `model is not in the measured profile enum: ${session.model}`);
      }
      if (
        session.effort
        && !(capability.modelEfforts?.[session.model] || capability.efforts || []).includes(session.effort)
      ) {
        return capabilityFailure(
          adapterId,
          `effort is not supported by model ${session.model}: ${session.effort}`,
        );
      }
      if (spec.requiresExecutionFence !== false && session.executionFence?.verified !== true) {
        return capabilityFailure(adapterId, 'verified execution fence is not attached to the session');
      }
      if (session.executionFence) {
        if (
          collabConstraintsDigest(session.executionFence.writeScope)
          !== collabConstraintsDigest(session.writeScope)
        ) {
          return failure(
            'invalid_request',
            'write_scope_changed',
            'execution fence writeScope changed after session open',
          );
        }
        if (session.executionFence.userId !== session.userId) {
          return failure(
            'user_constraint_violation',
            'user_constraint_violation',
            'execution fence user changed after session open',
          );
        }
        if (session.executionFence.grantVersion !== session.grantVersion) {
          return failure(
            'paused',
            'grant_version_changed',
            'execution fence grantVersion changed after session open',
          );
        }
        const fenceRoot = await realpath(session.executionFence.workspaceRoot).catch(() => null);
        if (fenceRoot !== session.cwd) {
          return capabilityFailure(adapterId, 'execution fence root no longer matches the session cwd');
        }
      }

      if (!spec.runCommand) {
        const verified = await validateCollabExecutionFenceHandle(session.executionFence, {
          workspaceRoot: session.cwd,
          writeScope: session.writeScope,
          userId: session.userId,
          grantVersion: session.grantVersion,
        });
        if (!verified.ok) return failure('capability_unavailable', 'execution_guard_required', verified.message);
      }
      if (session.closed) return failure('invalid_request', 'invalid_request', 'managed session is closed');
      const prompt = buildTurnPrompt(input, session);
      const expectedOfficialRef = session.officialRef;
      const resumed = Boolean(expectedOfficialRef);
      const args = resumed
        ? spec.buildResumeArgs({
            session,
            input,
            prompt,
            officialRef: expectedOfficialRef,
          })
        : spec.buildStartArgs({ session, input, prompt });
      const finalArgs = resumed && !args.includes(expectedOfficialRef)
        ? [expectedOfficialRef, ...args]
        : args;
      const cwd = session.cwd;
      const env = minimalAdapterEnvironment({
        ...(spec.env || {}),
        ...(session.executionFence?.env || {}),
      });
      const inputPayload = spec.promptViaStdin ? prompt : null;
      let invocation = {
        binary,
        args: finalArgs,
        argv: [binary, ...finalArgs],
      };
      if (session.executionFence) {
        invocation = session.executionFence.wrapInvocation({
          binary,
          args: finalArgs,
          argv: [binary, ...finalArgs],
          cwd,
        });
      }
      const audit = {
        argv: invocation.argv,
        cwd,
        env,
        inputSha256: digestText(prompt),
        resumed,
        fence: session.executionFence
          ? {
              backend: session.executionFence.backend,
              workspaceRoot: session.executionFence.workspaceRoot,
              writeScope: session.executionFence.writeScope,
            }
          : null,
      };
      const controller = new AbortController();
      let resolveProcessDone;
      const processDone = new Promise((resolve) => {
        resolveProcessDone = resolve;
      });
      const turn = {
        adapterId,
        turnId: input.turnId,
        callRef: randomUUID(),
        sessionId: session.relaySessionId,
        officialRef: expectedOfficialRef,
        status: 'running',
        events: [],
        result: null,
        permissionRequests: [],
        capabilityBinding: structuredClone(session.capabilityBinding),
        resumeEvidence: null,
        audit,
        controller,
        processDone,
        processEvidence: null,
      };
      session.activeTurn = turn;
      let response;
      try {
        response = await runCommand({
          binary: invocation.binary,
          args: invocation.args,
          argv: invocation.argv,
          cwd,
          env,
          input: inputPayload,
          signal: controller.signal,
          terminationGraceMs: spec.terminationGraceMs,
          audit,
        });
      } catch (error) {
        response = {
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: safeMessage(error),
        };
      }
      const inputEvidence = commandInputEvidence(response);
      const processEvidence = response.termination || {
        signals: controller.signal.aborted ? ['SIGTERM'] : [],
        exited:
          response.exitCode !== undefined
          || response.signal !== undefined
          || response.aborted === true,
        exitCode: response.exitCode ?? null,
        signal: response.signal ?? null,
      };
      turn.processEvidence = {
        ...processEvidence,
        inputError: inputEvidence.inputError,
        terminationReason:
          inputEvidence.terminationReason
          || processEvidence.terminationReason
          || null,
      };
      audit.inputError = turn.processEvidence.inputError;
      audit.terminationReason = turn.processEvidence.terminationReason;
      audit.inputEvidenceSources = inputEvidence.sources;
      resolveProcessDone(turn.processEvidence);
      if (turn.processEvidence.effect === 'effect_unknown') {
        turn.status = 'effect_unknown';
        session.activeTurn = null;
        session.turns.push(turn);
        return {
          ...failure(
            'effect_unknown',
            'effect_unknown',
            'provider process-tree termination could not be proven',
            { audit },
          ),
          turn,
          events: turn.events,
          audit,
        };
      }
      const parsed = parseJsonLines(response.stdout);
      const normalized = normalizeEvents(parsed, { turnId: input.turnId, adapterId });
      const sessionRef = session.officialRef || session.officialSessionSeed;
      const sessionArgIndex = invocation.argv.indexOf('--session-id');
      const invocationSessionId =
        sessionArgIndex >= 0 ? invocation.argv[sessionArgIndex + 1] : null;
      const officialSessionId =
        adapterId === 'claude-code'
          ? expectedOfficialRef || invocationSessionId || sessionRef
          : sessionRef;
      const currentClaudeResult =
        adapterId === 'claude-code'
          ? canonicalClaudeCurrentResult(parsed, {
              sessionId: officialSessionId,
            })
          : null;
      if (adapterId === 'claude-code') {
        if (currentClaudeResult) {
          const selectedError =
            currentClaudeResult.subtype === 'success'
              ? currentClaudeResult.raw.result
              : currentClaudeResult.raw.errors;
          normalized.result = {
            error: currentClaudeResult.isError ? selectedError : null,
            final: true,
            isError: currentClaudeResult.isError,
            terminal: true,
            text:
              currentClaudeResult.subtype === 'success'
                ? currentClaudeResult.raw.result
                : '',
          };
          normalized.termination = {
            completed: !currentClaudeResult.isError,
            reason: 'official_result',
          };
        } else {
          normalized.result = null;
          normalized.termination = null;
        }
      }
      turn.events = normalized.events;
      turn.result = normalized.result;
      turn.permissionRequests = normalized.permissionRequests;
      const processFailure =
        response.exitCode !== 0
          ? adapterFailureFromProcess(adapterId, { audit }, response)
          : null;
      const processCapabilityFailure =
        processFailure?.status === 'capability_unavailable'
          ? processFailure
          : null;
      const structuredCapabilityFailure =
        currentStructuredCapabilityFailure(adapterId, parsed, {
          sessionId: officialSessionId,
        }, currentClaudeResult);
      if (structuredCapabilityFailure || processCapabilityFailure) {
        const failed = structuredCapabilityFailure
          ? capabilityFailure(
              adapterId,
              structuredCapabilityFailure.category === 'authentication'
                ? `official provider authentication is unavailable (${structuredCapabilityFailure.code})`
                : `official provider model configuration is unavailable (${structuredCapabilityFailure.code})`,
            )
          : processCapabilityFailure;
        revokeCapability(failed.message);
        turn.status = failed.status;
        session.activeTurn = null;
        session.turns.push(turn);
        return {
          ...failed,
          ...(capability ? { capability } : {}),
          ...(structuredCapabilityFailure ? { structuredFailure: structuredCapabilityFailure } : {}),
          ...(parsed.errors.length > 0 ? { parseErrors: parsed.errors } : {}),
          turn,
          events: turn.events,
          audit,
        };
      }
      if (
        parsed.errors.length > 0
        && !(adapterId === 'claude-code' && currentClaudeResult)
      ) {
        turn.status = 'error';
        session.activeTurn = null;
        return failure(
          'error',
          'invalid_official_event',
          `${adapterId} emitted non-JSON event line(s)`,
          { lines: parsed.errors, audit },
        );
      }
      if (inputEvidence.failed && !controller.signal.aborted && response.aborted !== true) {
        const message = `${adapterId} stdin transport failed; refusing turn result`;
        turn.status = 'error';
        turn.error = {
          code: 'turn_failed',
          message,
        };
        session.activeTurn = null;
        session.turns.push(turn);
        return {
          ...failure(
            'error',
            'turn_failed',
            message,
            {
              exitCode: response.exitCode ?? null,
              signal: response.signal ?? null,
              inputError: inputEvidence.inputError,
              terminationReason: inputEvidence.terminationReason,
              stderr: String(response.stderr || '').slice(0, 2000),
              processEvidence: turn.processEvidence,
              audit,
            },
          ),
          turn,
          events: turn.events,
          result: turn.result,
          audit,
        };
      }
      const matchingContinuation = resumed
        ? normalized.events.find(
            (event) =>
              event.type === 'session'
              && event.data?.officialRef === expectedOfficialRef,
          ) || null
        : null;
      const resumeEventMismatch =
        resumed
        && normalized.officialRef
        && normalized.officialRef !== expectedOfficialRef;
      for (const request of normalized.permissionRequests) {
        if (request.officialRequestId) {
          const event = turn.events.find(
            (item) => item.type === 'permission_request' && item.data === request,
          );
          if (event) {
            const pending = {
              event,
              turn,
              session,
              actionDigest: permissionDigest(event),
              grantVersion:
                request.grantVersion
                ?? request.grant_version
                ?? session.grantVersion,
            };
            officialPermissionsFor(session).set(
              officialPermissionKey(session.runId, request.officialRequestId),
              pending,
            );
            officialPermissionEvents.set(event, pending);
          }
        }
      }
      if (
        normalized.officialRef
        && (!resumed || normalized.officialRef === expectedOfficialRef)
      ) {
        turn.officialRef = normalized.officialRef;
        session.officialRef = normalized.officialRef;
        session.events = [...(session.events || []), ...normalized.events];
      } else {
        session.events = [...(session.events || []), ...normalized.events];
      }
      if (controller.signal.aborted || response.aborted === true) {
        turn.status = 'cancelled';
        session.activeTurn = null;
        session.turns.push(turn);
        return failure('cancelled', 'cancelled', `${adapterId} turn was cancelled`, {
          turn,
          events: turn.events,
          audit,
        });
      }
      if (processFailure) {
        turn.status = processFailure.status;
        session.activeTurn = null;
        session.turns.push(turn);
        return {
          ...processFailure,
          ...(capability ? { capability } : {}),
          turn,
          events: turn.events,
          audit,
        };
      }
      const failedResultData =
        adapterId === 'claude-code'
          ? currentClaudeResult?.isError
            ? normalized.result
            : null
          : normalized.events.find(
              (event) => event.type === 'result' && event.data?.isError === true,
            )?.data || null;
      if (failedResultData) {
        const message = JSON.stringify(
          failedResultData.error || failedResultData.text || '',
        );
        const failed = /429|rate.?limit|quota/i.test(message)
          ? capabilityFailure(adapterId, 'official provider reported a rate limit or exhausted quota')
          : failure('error', 'official_result_error', message, { audit });
        if (failed.status === 'capability_unavailable') {
          revokeCapability(failed.message);
        }
        turn.status = failed.status;
        session.activeTurn = null;
        session.turns.push(turn);
        return {
          ...failed,
          ...(capability ? { capability } : {}),
          turn,
          events: turn.events,
          audit,
        };
      }
      if (resumed && (!matchingContinuation || resumeEventMismatch)) {
        turn.status = 'effect_unknown';
        turn.resumeEvidence = {
          adapterId,
          version: session.capabilityBinding?.version || null,
          evidenceRef: session.capabilityBinding?.evidenceRef || null,
          configurationEvidenceRef:
            session.capabilityBinding?.configurationEvidenceRef || null,
          configurationDigest: session.capabilityBinding?.configurationDigest || null,
          expectedOfficialRef,
          observedOfficialRef: normalized.officialRef || null,
        };
        session.activeTurn = null;
        session.turns.push(turn);
        return {
          ...failure(
            'effect_unknown',
            resumeEventMismatch ? 'resume_evidence_mismatch' : 'missing_resume_evidence',
            resumeEventMismatch
              ? 'official session event does not match the expected native continuation'
              : 'native resume produced no official continuation event',
            { audit },
          ),
          turn,
          events: turn.events,
          audit,
        };
      }
      session.turns.push(turn);
      session.activeTurn = null;
      if (turn.permissionRequests.length > 0 && !turn.result) {
        turn.status = 'permission_required';
        return success('permission_required', {
          turn,
          events: turn.events,
          audit,
          permissionRequests: turn.permissionRequests,
        });
      }
      if (!turn.result || (normalized.termination && normalized.termination.completed === false)) {
        turn.status = 'error';
        return {
          ...failure(
            'error',
            'missing_result',
            `${adapterId} exited successfully without a current-turn result`,
            { audit },
          ),
          turn,
          events: turn.events,
          audit,
        };
      }
      turn.status = 'completed';
      if (resumed) {
        turn.resumeEvidence = {
          adapterId,
          version: session.capabilityBinding?.version || null,
          evidenceRef: session.capabilityBinding?.evidenceRef || null,
          configurationEvidenceRef:
            session.capabilityBinding?.configurationEvidenceRef || null,
          configurationDigest: session.capabilityBinding?.configurationDigest || null,
          officialRef: expectedOfficialRef,
          eventSeq: matchingContinuation.seq,
          rawType: matchingContinuation.rawType,
        };
        session.historyMode = 'native_resumed';
        delete session.resumeIntent;
      }
      session.officialRef = turn.officialRef || session.officialRef;
      return success('completed', {
        turn,
        session,
        events: turn.events,
        result: turn.result,
        audit,
      });
    }),

    async readEvents(turn, cursor = 0, recovery = null) {
      if (typeof spec.readEvents === 'function') {
        return spec.readEvents(turn, cursor, recovery);
      }
      if (!turn || !Array.isArray(turn.events)) {
        return failure('invalid_request', 'invalid_request', 'turn is missing its event log');
      }
      const events = recoveryEventWindow(turn.events, cursor, recovery);
      return success('events', {
        events,
        nextCursor: recoveryNextCursor(events, cursor),
      });
    },

    async respondPermission(request, decision = {}) {
      if (typeof spec.respondPermission === 'function') {
        return spec.respondPermission(request, decision);
      }
      if (!request || request.type !== 'permission_request') {
        return failure('invalid_request', 'invalid_request', 'official permission request is required');
      }
      if (
        decision.trustedChannel !== true
        || decision.actor?.kind !== 'user'
        || decision.actor?.authenticated !== true
      ) {
        return failure('unauthorized', 'unauthorized', 'only the trusted user channel may answer permissions');
      }
      if (!['allow', 'deny'].includes(decision.decision)) {
        return failure('invalid_request', 'invalid_request', 'permission decision must be allow or deny');
      }
      if (!request.data?.officialRequestId) {
        return unsupported(adapterId, 'respondPermission', 'official permission request id is missing');
      }
      const pending = officialPermissionEvents.get(request);
      if (!pending) {
        return failure(
          'invalid_request',
          'unknown_official_request',
          'permission request did not originate from the managed adapter event stream',
        );
      }
      if (
        typeof decision.turnId !== 'string'
        || typeof decision.approvalId !== 'string'
        || typeof decision.actionDigest !== 'string'
        || !Number.isInteger(decision.grantVersion)
        || !Number.isFinite(decision.expiresAt)
      ) {
        return failure(
          'invalid_request',
          'invalid_request',
          'permission response requires turnId, approvalId, actionDigest, grantVersion, and expiresAt',
        );
      }
      if (decision.runId !== undefined && decision.runId !== pending.session.runId) {
        return failure(
          'invalid_request',
          'run_binding_mismatch',
          'permission response runId does not match the managed session',
        );
      }
      if (
        decision.trustedChannel !== true
        || decision.actor?.kind !== 'user'
        || decision.actor?.authenticated !== true
        || decision.actor?.id !== pending.session.userId
      ) {
        return failure('unauthorized', 'unauthorized', 'permission user does not own the managed session');
      }
      if (Date.now() >= decision.expiresAt) {
        return failure('paused', 'approval_expired', 'permission approval expired before response');
      }
      const approval = pending.session.permissionApprovals.find(
        (item) => item.approvalId === decision.approvalId,
      );
      if (!approval) {
        return failure('invalid_request', 'unknown_approval', 'pending approval is not bound to this session');
      }
      if (approval.usedAt) {
        return failure('invalid_request', 'approval_consumed', 'pending approval was already consumed');
      }
      if (
        approval.userId !== decision.actor.id
        || approval.officialRequestId !== request.data.officialRequestId
        || (approval.adapterId !== undefined && approval.adapterId !== adapterId)
        || (
          approval.participantId !== undefined
          && approval.participantId !== pending.session.participantId
        )
        || approval.turnId !== decision.turnId
        || approval.actionDigest !== decision.actionDigest
        || approval.grantVersion !== decision.grantVersion
        || approval.expiresAt !== decision.expiresAt
      ) {
        return failure('invalid_request', 'approval_mismatch', 'permission decision does not match pending approval');
      }
      if (decision.turnId !== request.turnId || pending.turn.turnId !== decision.turnId) {
        return failure('stale_turn', 'stale_turn', 'permission decision belongs to another turn');
      }
      if (decision.grantVersion !== pending.grantVersion) {
        return failure('stale_turn', 'grant_version_changed', 'permission grantVersion is stale');
      }
      if (permissionDigest(request) !== pending.actionDigest) {
        return failure('invalid_request', 'action_changed', 'permission action changed after approval');
      }
      if (request.respondedAt) {
        return failure('invalid_request', 'approval_consumed', 'permission request was already answered');
      }
      if (!spec.permissionResponder) {
        return unsupported(
          adapterId,
          'respondPermission',
          'this one-shot CLI path does not expose a host permission transport',
        );
      }
      if (pending.session.permissionApprovalConsumer) {
        const consumed = await pending.session.permissionApprovalConsumer(decision);
        if (!consumed?.ok) return consumed;
      }
      const answered = await spec.permissionResponder({ request, decision: decision.decision });
      if (!answered?.ok) return answered;
      if (!Array.isArray(answered.events) || answered.events.length === 0) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'permission responder returned without observable same-turn continuation events',
        );
      }
      const continuation = normalizeEvents(
        {
          events: answered.events.map((raw, index) => ({ raw, line: index + 1 })),
        },
        {
          turnId: pending.turn.turnId,
          adapterId,
        },
      );
      const foreignTurn = answered.events.find(
        (raw) =>
          raw?.turn_id !== undefined
          && raw.turn_id !== pending.turn.turnId,
      );
      if (foreignTurn) {
        return failure('stale_turn', 'stale_turn', 'permission continuation belongs to another turn');
      }
      const nextPermission = answered.status === 'permission_required'
        || continuation.permissionRequests.length > 0;
      if (
        decision.decision === 'allow'
        && !nextPermission
        && (!continuation.result || !continuation.termination)
      ) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'allowed permission was not followed by a current-turn result and termination',
        );
      }
      if (decision.decision === 'deny' && !nextPermission && !continuation.termination) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'denied permission was not followed by a terminal event',
        );
      }
      const offset = pending.turn.events.length;
      const adjusted = continuation.events.map((event) => ({
        ...event,
        seq: event.seq + offset,
        continuedAfterPermission: true,
      }));
      const nextRequests = new Map();
      const sessionPermissions = officialPermissionsFor(pending.session);
      for (const event of adjusted) {
        if (event.type !== 'permission_request') continue;
        const nextRequest = event.data;
        const officialRequestId = nextRequest?.officialRequestId;
        if (
          !officialRequestId
          || sessionPermissions.has(
            officialPermissionKey(pending.session.runId, officialRequestId),
          )
          || nextRequests.has(officialRequestId)
        ) {
          return failure('effect_unknown', 'effect_unknown', 'permission continuation must use fresh request IDs');
        }
        nextRequests.set(officialRequestId, {
          event,
          turn: pending.turn,
          session: pending.session,
          actionDigest: permissionDigest(event),
          grantVersion: nextRequest.grantVersion
            ?? nextRequest.grant_version
            ?? pending.session.grantVersion,
        });
      }
      for (const [officialRequestId, nextRequest] of nextRequests) {
        sessionPermissions.set(
          officialPermissionKey(pending.session.runId, officialRequestId),
          nextRequest,
        );
        officialPermissionEvents.set(nextRequest.event, nextRequest);
      }
      pending.turn.events.push(...adjusted);
      pending.turn.permissionRequests.push(...continuation.permissionRequests);
      pending.turn.result = continuation.result || pending.turn.result;
      pending.turn.continuationTermination = continuation.termination;
      pending.turn.continuationRequestId = request.data.officialRequestId;
      approval.usedAt = new Date().toISOString();
      request.respondedAt = new Date().toISOString();
      request.decision = decision.decision;
      if (nextPermission) {
        pending.turn.status = 'permission_required';
        return success('permission_required', {
          officialRequestId: request.data.officialRequestId,
          decision: decision.decision,
          termination: continuation.termination,
          events: adjusted,
          turn: pending.turn,
          permissionRequests: continuation.permissionRequests,
        });
      }
      if (decision.decision === 'allow') {
        pending.turn.status = 'completed';
        return success('resumed', {
          officialRequestId: request.data.officialRequestId,
          decision: decision.decision,
          termination: continuation.termination,
          events: adjusted,
        });
      }
      pending.turn.status = 'denied';
      return success('denied', {
        officialRequestId: request.data.officialRequestId,
        decision: decision.decision,
        termination: continuation.termination,
        events: adjusted,
      });
    },

    async cancelTurn(turn) {
      if (typeof spec.cancelTurn === 'function') {
        return spec.cancelTurn(turn);
      }
      if (!turn || turn.adapterId !== adapterId) {
        return failure('invalid_request', 'invalid_request', 'turn belongs to another adapter');
      }
      if (turn.status === 'completed') return success('already_terminated', { turn });
      if (turn.status === 'cancelled') return success('cancelled', { turn });
      if (!turn.controller || turn.controller.signal.aborted) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'turn has no live process evidence for cancellation',
          { turn },
        );
      }
      turn.controller.abort();
      const grace = Number.isFinite(spec.terminationGraceMs)
        ? Math.max(25, Math.min(spec.terminationGraceMs, 10_000))
        : 1000;
      const termination = await Promise.race([
        turn.processDone,
        new Promise((resolve) => setTimeout(() => resolve(null), grace + 2000)),
      ]);
      if (!termination?.exited) {
        return failure(
          'effect_unknown',
          'effect_unknown',
          'process termination was not observed within the bounded cancellation window',
          { turn },
        );
      }
      return success('cancel_requested', { turn, termination });
    },

    async closeSession(session) {
      if (typeof spec.closeSession === 'function') {
        return spec.closeSession(session);
      }
      if (!session || session.adapterId !== adapterId) {
        return failure('invalid_request', 'invalid_request', 'session belongs to another adapter');
      }
      const hadActiveTurn = Boolean(session.activeTurn);
      let termination = null;
      if (session.activeTurn?.controller) {
        session.activeTurn.controller.abort();
        const grace = Number.isFinite(spec.terminationGraceMs)
          ? Math.max(25, Math.min(spec.terminationGraceMs, 10_000))
          : 1000;
        termination = await Promise.race([
          session.activeTurn.processDone,
          new Promise((resolve) => setTimeout(() => resolve(null), grace + 2000)),
        ]);
        if (!termination?.exited) {
          return failure(
            'effect_unknown',
            'effect_unknown',
            'close did not observe bounded process termination',
            { session },
          );
        }
      }
      session.closed = true;
      session.activeTurn = null;
      return success('closed', {
        officialRef: session.officialRef,
        persisted: session.officialRef !== null,
        termination,
        terminated: !hadActiveTurn || termination?.exited === true,
      });
    },
  };

  if (officialAuthority) {
    const authority = Object.freeze({ ...officialAuthority });
    adapter.createRestrictedFacade = (allowedOperations) => {
      const facade = createAdapterCapabilityFacade(
        adapter,
        capability,
        allowedOperations,
      );
      REGISTERED_OFFICIAL_CLI_ADAPTERS.set(facade, authority);
      return facade;
    };
    const finalAdapter = Object.freeze(adapter);
    REGISTERED_OFFICIAL_CLI_ADAPTERS.set(finalAdapter, authority);
    return finalAdapter;
  }
  return Object.freeze(adapter);
};

export const createCliAdapter = (spec) =>
  createCliAdapterInternal(spec, null);

const createOfficialCliAdapter = (definition, spec = {}) =>
  createCliAdapterInternal({
    ...spec,
    adapterId: definition.adapterId,
  }, {
    kind: definition.kind,
    adapterId: definition.adapterId,
  });

export const createOfficialCodexCliAdapter = (spec = {}) =>
  createOfficialCliAdapter(OFFICIAL_CLI_AUTHORITIES.codex, spec);

export const createOfficialClaudeCliAdapter = (spec = {}) =>
  createOfficialCliAdapter(OFFICIAL_CLI_AUTHORITIES.claude, spec);

export const createOfficialKimiCliAdapter = (spec = {}) =>
  createOfficialCliAdapter(OFFICIAL_CLI_AUTHORITIES.kimi, spec);

export const registeredOfficialCliAdapterAuthority = (adapter) => {
  if (!adapter || typeof adapter !== 'object') return null;
  const metadata = REGISTERED_OFFICIAL_CLI_ADAPTERS.get(adapter);
  const getCapability = adapterOwnOperation(adapter, 'getCapability');
  if (!metadata || !getCapability) return null;
  let capability;
  try {
    capability = getCapability.call(adapter);
  } catch {
    return null;
  }
  const operations = Array.isArray(capability?.operations)
    ? [...new Set(capability.operations)]
    : [];
  return Object.freeze({
    kind: metadata.kind,
    adapterId: metadata.adapterId,
    operations: Object.freeze(operations),
  });
};

export const createAdapterRegistry = (initialAdapters = []) => {
  const adapters = new Map();

  const register = (adapter) => {
    if (!adapter || typeof adapter.adapterId !== 'string' || adapter.adapterId.trim() === '') {
      return failure('invalid_request', 'invalid_request', 'adapterId is required');
    }
    if (adapters.has(adapter.adapterId)) {
      return failure('unsupported', 'duplicate_adapter', `adapter already registered: ${adapter.adapterId}`);
    }
    const missing = ADAPTER_OPERATIONS.find((operation) => typeof adapter[operation] !== 'function');
    if (missing) {
      return failure(
        'unsupported',
        'invalid_adapter',
        `${adapter.adapterId} is missing operation ${missing}`,
      );
    }
    const rawCapability = adapter.getCapability?.();
    const initialCapabilityError = adapter.getCapabilityError?.();
    if (!rawCapability && initialCapabilityError) {
      return {
        ...failure(
          'unsupported',
          initialCapabilityError.code,
          initialCapabilityError.error?.message || initialCapabilityError.message || 'adapter capability is invalid',
        ),
        receipt: initialCapabilityError,
      };
    }
    const normalized = normalizeAdapterCapability(rawCapability);
    if (!normalized.ok) {
      return {
        ...failure(
          'unsupported',
          normalized.receipt.code,
          normalized.receipt.error?.message || 'adapter capability is invalid',
        ),
        receipt: normalized.receipt,
      };
    }
    if (normalized.capability.operations.includes('probeTurn') && typeof adapter.probeTurn !== 'function') {
      return failure('unsupported', 'invalid_adapter', adapter.adapterId + ' is missing operation probeTurn');
    }
    adapters.set(adapter.adapterId, adapter);
    return success('registered', { capability: normalized.capability });
  };

  for (const adapter of initialAdapters) {
    const registered = register(adapter);
    if (!registered.ok) throw new Error(registered.message);
  }

  return {
    register,
    get(adapterId) {
      return adapters.get(adapterId) || null;
    },
    capabilities() {
      return [...adapters.values()].map((adapter) => adapter.getCapability()).filter(Boolean);
    },
    async invoke(adapterId, operation, ...args) {
      if (!OBSERVABLE_ADAPTER_OPERATIONS.includes(operation)) {
        return unsupported(adapterId || 'adapter', operation, 'unknown operation');
      }
      const adapter = adapters.get(adapterId);
      if (!adapter) {
        return failure(
          'capability_unavailable',
          'capability_unavailable',
          `adapter is not registered: ${adapterId}`,
        );
      }
      const capability = adapter.getCapability();
      if (!capability?.operations?.includes(operation)) {
        return unsupported(adapterId, operation, 'operation is absent from the validated capability');
      }
      if (operation !== 'probe' && capability?.verified !== true) {
        return capabilityFailure(adapterId, 'verified capability is not available');
      }
      try {
        return await adapter[operation](...args);
      } catch (error) {
        return failure('error', 'adapter_error', safeMessage(error));
      }
    },
  };
};
