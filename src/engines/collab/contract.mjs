// relay_collab public contract. Coordinator/store/scheduler code lives outside P1;
// this module validates and normalizes what later stages are allowed to persist.
import { createHash } from 'node:crypto';
import { toolText } from '../../util.mjs';

export const COLLAB_SCHEMA_VERSION = 1;

const COLLAB_TASK_RE = /^T\d+$/;
const UNSAFE_DYNAMIC_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export const COLLAB_ACTIONS = Object.freeze([
  'start',
  'plan',
  'status',
  'send',
  'inbox',
  'report',
  'confirm',
  'authorize',
  'resume',
  'cancel',
]);
export const COLLAB_PUBLIC_ACTIONS = Object.freeze([
  ...COLLAB_ACTIONS,
  'resolve_cancel_effect',
]);

export const COLLAB_MODES = Object.freeze(['worktree', 'result']);
export const COLLAB_OUTCOMES = Object.freeze(['wait', 'propose', 'fail']);
export const COLLAB_CONFIRM_DECISIONS = Object.freeze(['accept', 'revise']);
export const COLLAB_AUTHORIZATION_DECISIONS = Object.freeze(['allow', 'deny']);
export const COLLAB_CANCEL_EFFECT_RESOLUTIONS = Object.freeze([
  'not_entered',
  'terminated',
  'isolated',
]);
export const COLLAB_TERMINAL_STATUSES = Object.freeze([
  'cancelled',
  'completed',
  'end_turn',
  'error',
  'exited',
  'failed',
  'interrupted',
  'refusal',
  'terminated',
]);
export const COLLAB_TERMINAL_SOURCES = Object.freeze(['provider', 'process']);

export const ADAPTER_OPERATIONS = Object.freeze([
  'probe',
  'openSession',
  'resumeSession',
  'startTurn',
  'readEvents',
  'respondPermission',
  'cancelTurn',
  'closeSession',
]);

// probeTurn is optional. Existing CLI adapters need not implement it.
export const OBSERVABLE_ADAPTER_OPERATIONS = Object.freeze([...ADAPTER_OPERATIONS, 'probeTurn']);

export const REQUIRED_CAPABILITY_OPERATIONS = Object.freeze([
  'probe',
  'openSession',
  'startTurn',
  'readEvents',
  'closeSession',
]);

export const COLLAB_STATUSES = Object.freeze({
  VALIDATED: 'validated',
  ACCEPTED: 'accepted',
  WAITING: 'waiting',
  RUNNING: 'running',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  REJECTED: 'rejected',
  UNAVAILABLE: 'unavailable',
  EFFECT_UNKNOWN: 'effect_unknown',
});

export const COLLAB_ERROR_CODES = Object.freeze({
  INVALID_REQUEST: 'invalid_request',
  UNSUPPORTED_ACTION: 'unsupported_action',
  UNSUPPORTED_MODE: 'unsupported_mode',
  EXTRA_FIELD: 'extra_field',
  UNAUTHORIZED: 'unauthorized',
  USER_CONSTRAINT_VIOLATION: 'user_constraint_violation',
  DUPLICATE_ID: 'duplicate_id',
  UNKNOWN_REFERENCE: 'unknown_reference',
  GRAPH_CYCLE: 'graph_cycle',
  CAPABILITY_UNSUPPORTED: 'capability_unsupported',
  VERSION_CONFLICT: 'version_conflict',
  STALE_TURN: 'stale_turn',
  CANDIDATE_CHANGED: 'candidate_changed',
  CANDIDATE_NOT_FROZEN: 'candidate_not_frozen',
  IDEMPOTENCY_CONFLICT: 'idempotency_conflict',
  NOT_FOUND: 'not_found',
  START_GRANT_INVALID: 'start_grant_invalid',
  START_GRANT_EXPIRED: 'start_grant_expired',
  COORDINATOR_UNAVAILABLE: 'coordinator_unavailable',
});

const ACTION_SPECS = Object.freeze({
  start: {
    fields: ['mode', 'task', 'constraints', 'requestId'],
    required: ['mode', 'constraints', 'requestId'],
  },
  plan: {
    fields: ['runId', 'expectedPlanRevision', 'participants', 'nodes', 'requestId'],
    required: ['runId', 'expectedPlanRevision', 'participants', 'nodes', 'requestId'],
  },
  status: {
    fields: ['runId'],
    required: ['runId'],
  },
  send: {
    fields: ['runId', 'to', 'body', 'inReplyTo', 'requestId'],
    required: ['runId', 'to', 'body', 'requestId'],
  },
  inbox: {
    fields: ['runId', 'recipient', 'cursor', 'limit'],
    required: ['runId', 'recipient'],
  },
  report: {
    fields: ['runId', 'nodeId', 'attempt', 'turnId', 'outcome', 'requestId'],
    required: ['runId', 'nodeId', 'attempt', 'turnId', 'outcome', 'requestId'],
  },
  confirm: {
    fields: ['runId', 'candidateId', 'evidenceDigest', 'decision', 'requestId'],
    required: ['runId', 'candidateId', 'evidenceDigest', 'decision', 'requestId'],
  },
  authorize: {
    fields: ['runId', 'approvalId', 'decision', 'requestId'],
    required: ['runId', 'approvalId', 'decision', 'requestId'],
  },
  resume: {
    fields: ['runId', 'nodeId', 'requestId'],
    required: ['runId', 'requestId'],
  },
  cancel: {
    fields: ['runId', 'nodeId', 'requestId'],
    required: ['runId', 'requestId'],
  },
  resolve_cancel_effect: {
    fields: [
      'runId',
      'turnId',
      'effectGeneration',
      'resolution',
      'evidence',
      'evidenceIdentifier',
      'confirm',
      'requestId',
    ],
    required: [
      'runId',
      'turnId',
      'effectGeneration',
      'resolution',
      'confirm',
      'requestId',
    ],
  },
});

const PARTICIPANT_FIELDS = new Set([
  'participantId',
  'adapterId',
  'name',
  'role',
  'model',
  'effort',
  'sessionRef',
  'writeScope',
]);

const NODE_FIELDS = new Set([
  'nodeId',
  'participantId',
  'nodeRevision',
  'grantVersion',
  'role',
  'title',
  'acceptance',
  'dependsOn',
  'inputRefs',
  'writeScope',
  'model',
  'effort',
]);

const CONSTRAINT_FIELDS = new Set([
  'version',
  'participants',
  'allowedParticipants',
  'dependencies',
  'allowedModes',
  'returnTo',
  'acceptance',
]);

const DEPENDENCY_FIELDS = new Set(['before', 'after']);

const CAPABILITY_FIELDS = new Set([
  'adapterId',
  'version',
  'verified',
  'evidenceRef',
  'operations',
  'models',
  'supportsEffort',
  'efforts',
  'transport',
  'authentication',
  'catalogEvidenceRef',
  'modelEfforts',
  'defaultModel',
  'defaultEffort',
  'effectiveConfigurations',
  'configurationEvidenceRef',
]);

const EFFECTIVE_CONFIGURATION_FIELDS = new Set([
  'model',
  'effort',
  'evidenceRef',
]);

const CANCEL_EFFECT_EVIDENCE_FIELDS = new Set([
  'terminalStatus',
  'source',
  'identifier',
  'processIdentifier',
  'adapterId',
  'reason',
]);

const START_GRANT_FIELDS = new Set([
  'userId',
  'initiatorId',
  'controlRoot',
  'constraintsDigest',
  'constraints',
  'expiresAt',
  'generation',
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const failure = (code, message, details = null) => ({
  ok: false,
  code,
  message,
  details,
});

const unknownFields = (value, allowed, label) => {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length === 0) return null;
  return failure(
    COLLAB_ERROR_CODES.EXTRA_FIELD,
    `${label} contains unsupported field(s): ${unknown.join(', ')}`,
    { fields: unknown },
  );
};

const requiredField = (value, key, label) => {
  if (Object.hasOwn(value, key) && value[key] !== undefined) return null;
  return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label}.${key} is required`, {
    path: `${label}.${key}`,
  });
};

const stringValue = (value, label, { allowEmpty = false } = {}) => {
  if (typeof value !== 'string') {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be a string`, { path: label });
  }
  const normalized = value.trim();
  if (!allowEmpty && normalized === '') {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must not be empty`, { path: label });
  }
  return { ok: true, value: normalized };
};

const boundedStringValue = (value, label, { maxLength, allowEmpty = false } = {}) => {
  const read = stringValue(value, label, { allowEmpty });
  if (!read.ok) return read;
  if (read.value.length > maxLength) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `${label} must not exceed ${maxLength} characters`,
      { path: label },
    );
  }
  return read;
};

const booleanValue = (value, label) => (
  typeof value === 'boolean'
    ? { ok: true, value }
    : failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        `${label} must be a boolean`,
        { path: label },
      )
);

const taskValue = (value) => {
  const read = stringValue(value, 'task');
  if (!read.ok) return read;
  if (!COLLAB_TASK_RE.test(read.value)) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'task must use the T<digits> form accepted by the core task parser',
      { path: 'task' },
    );
  }
  return read;
};

const dynamicKeyValue = (value, label) => {
  const read = stringValue(value, label);
  if (!read.ok) return read;
  if (
    UNSAFE_DYNAMIC_KEYS.has(read.value)
    || /[\u0000-\u001f\u007f]/.test(read.value)
  ) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `${label} contains an unsupported dynamic key: ${read.value}`,
      { path: label, key: read.value },
    );
  }
  return read;
};

const messageBodyValue = (value, label) => {
  if (typeof value !== 'string') {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be a string`, { path: label });
  }
  if (value.length === 0) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must not be empty`, { path: label });
  }
  return { ok: true, value };
};

const integerValue = (value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  if (!Number.isInteger(value) || value < min || value > max) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `${label} must be an integer from ${min} to ${max}`,
      { path: label },
    );
  }
  return { ok: true, value };
};

const stringArrayValue = (value, label, { nonEmpty = false } = {}) => {
  if (!Array.isArray(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an array`, { path: label });
  }
  if (nonEmpty && value.length === 0) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must not be empty`, { path: label });
  }
  const normalized = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = stringValue(value[index], `${label}[${index}]`);
    if (!item.ok) return item;
    normalized.push(item.value);
  }
  return { ok: true, value: normalized };
};

const assignString = (target, source, key, label) => {
  if (!Object.hasOwn(source, key)) return null;
  const read = stringValue(source[key], `${label}.${key}`);
  if (!read.ok) return read;
  target[key] = read.value;
  return null;
};

const assignStringArray = (target, source, key, label) => {
  if (!Object.hasOwn(source, key)) return null;
  const read = stringArrayValue(source[key], `${label}.${key}`);
  if (!read.ok) return read;
  target[key] = read.value;
  return null;
};

const normalizeScopeEntry = (value, label) => {
  const read = stringValue(value, label);
  if (!read.ok) return read;
  if (/[\u0000-\u001f\u007f]/.test(read.value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} contains a control character`);
  }
  const portable = read.value.replaceAll('\\', '/');
  if (
    portable.startsWith('/')
    || portable === '~'
    || portable.startsWith('~/')
    || /^[A-Za-z]:\//.test(portable)
  ) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `${label} must be a repository-relative scope`,
    );
  }
  const segments = [];
  for (const segment of portable.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      return failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        `${label} must not traverse outside its repository-relative scope`,
      );
    }
    if (
      segment.includes(':')
      || (segment.includes('**') && segment !== '**')
      || /[?[\]{}]/.test(segment)
      || !/^[A-Za-z0-9._@+*~-]+$/.test(segment)
    ) {
      return failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        `${label} contains an unsupported path or glob segment: ${segment}`,
      );
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must not be empty`);
  }
  return { ok: true, value: segments.join('/') };
};

const normalizeScopeArray = (value, label) => {
  const entries = stringArrayValue(value, label);
  if (!entries.ok) return entries;
  const normalized = [];
  for (let index = 0; index < entries.value.length; index += 1) {
    const scope = normalizeScopeEntry(entries.value[index], `${label}[${index}]`);
    if (!scope.ok) return scope;
    if (!normalized.includes(scope.value)) normalized.push(scope.value);
  }
  return { ok: true, value: normalized.sort() };
};

export const normalizeCollabWriteScope = (value, label = 'writeScope') =>
  normalizeScopeArray(value, label);

const normalizeParticipant = (value, label, { roleRequired = true } = {}) => {
  if (!isObject(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an object`, { path: label });
  }
  const extra = unknownFields(value, PARTICIPANT_FIELDS, label);
  if (extra) return extra;
  const required = roleRequired ? ['participantId', 'adapterId', 'role'] : ['participantId', 'adapterId'];
  for (const key of required) {
    const missing = requiredField(value, key, label);
    if (missing) return missing;
  }

  const participant = {};
  for (const key of ['participantId', 'adapterId']) {
    const read = key === 'participantId'
      ? dynamicKeyValue(value[key], `${label}.${key}`)
      : stringValue(value[key], `${label}.${key}`);
    if (!read.ok) return read;
    participant[key] = read.value;
  }
  for (const key of ['name', 'role', 'model', 'effort', 'sessionRef']) {
    const error = assignString(participant, value, key, label);
    if (error) return error;
  }
  if (Object.hasOwn(value, 'writeScope')) {
    const scope = normalizeScopeArray(value.writeScope, `${label}.writeScope`);
    if (!scope.ok) return scope;
    participant.writeScope = scope.value;
  }
  return { ok: true, value: participant };
};

const normalizeParticipants = (value, label, options = {}) => {
  if (!Array.isArray(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an array`, { path: label });
  }
  if (options.nonEmpty && value.length === 0) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must not be empty`, { path: label });
  }
  const participants = [];
  for (let index = 0; index < value.length; index += 1) {
    const read = normalizeParticipant(value[index], `${label}[${index}]`, options);
    if (!read.ok) return read;
    participants.push(read.value);
  }
  return { ok: true, value: participants };
};

const normalizeNode = (value, label) => {
  if (!isObject(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an object`, { path: label });
  }
  const extra = unknownFields(value, NODE_FIELDS, label);
  if (extra) return extra;
  for (const key of ['nodeId', 'participantId']) {
    const missing = requiredField(value, key, label);
    if (missing) return missing;
  }

  const node = {};
  for (const key of ['nodeId', 'participantId']) {
    const read = key === 'participantId'
      ? dynamicKeyValue(value[key], `${label}.${key}`)
      : stringValue(value[key], `${label}.${key}`);
    if (!read.ok) return read;
    node[key] = read.value;
  }
  for (const key of ['nodeRevision', 'grantVersion']) {
    if (!Object.hasOwn(value, key)) continue;
    const read = integerValue(value[key], `${label}.${key}`, { min: 1 });
    if (!read.ok) return read;
    node[key] = read.value;
  }
  for (const key of ['role', 'model', 'effort', 'title', 'acceptance']) {
    const error = assignString(node, value, key, label);
    if (error) return error;
  }
  if (Object.hasOwn(node, 'title') !== Object.hasOwn(node, 'acceptance')) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `${label} must provide title and acceptance together`,
      { path: label },
    );
  }
  for (const key of ['dependsOn', 'inputRefs']) {
    const error = assignStringArray(node, value, key, label);
    if (error) return error;
  }
  if (Object.hasOwn(value, 'writeScope')) {
    const scope = normalizeScopeArray(value.writeScope, `${label}.writeScope`);
    if (!scope.ok) return scope;
    node.writeScope = scope.value;
  }
  node.dependsOn ||= [];
  node.inputRefs ||= [];
  node.writeScope ||= [];
  node.nodeRevision ||= 1;
  node.grantVersion ||= 1;
  return { ok: true, value: node };
};

const normalizeNodes = (value, label) => {
  if (!Array.isArray(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an array`, { path: label });
  }
  const nodes = [];
  for (let index = 0; index < value.length; index += 1) {
    const read = normalizeNode(value[index], `${label}[${index}]`);
    if (!read.ok) return read;
    nodes.push(read.value);
  }
  return { ok: true, value: nodes };
};

const normalizeDependency = (value, label) => {
  if (!isObject(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an object`, { path: label });
  }
  const extra = unknownFields(value, DEPENDENCY_FIELDS, label);
  if (extra) return extra;
  for (const key of ['before', 'after']) {
    const missing = requiredField(value, key, label);
    if (missing) return missing;
  }
  const before = stringValue(value.before, `${label}.before`);
  if (!before.ok) return before;
  const after = stringValue(value.after, `${label}.after`);
  if (!after.ok) return after;
  if (before.value === after.value) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `${label} must connect two distinct participants`,
    );
  }
  return { ok: true, value: { before: before.value, after: after.value } };
};

const normalizeDependencies = (value, label) => {
  if (!Array.isArray(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an array`, { path: label });
  }
  const dependencies = [];
  for (let index = 0; index < value.length; index += 1) {
    const read = normalizeDependency(value[index], `${label}[${index}]`);
    if (!read.ok) return read;
    dependencies.push(read.value);
  }
  return { ok: true, value: dependencies };
};

const normalizeConstraints = (value, label = 'constraints') => {
  if (!isObject(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an object`, { path: label });
  }
  const extra = unknownFields(value, CONSTRAINT_FIELDS, label);
  if (extra) return extra;
  for (const key of ['version', 'participants']) {
    const missing = requiredField(value, key, label);
    if (missing) return missing;
  }

  const constraints = {};
  const version = integerValue(value.version, `${label}.version`, { min: 1 });
  if (!version.ok) return version;
  constraints.version = version.value;

  const participants = normalizeParticipants(value.participants, `${label}.participants`);
  if (!participants.ok) return participants;
  constraints.participants = participants.value;
  if (Object.hasOwn(value, 'allowedParticipants')) {
    const allowed = normalizeParticipants(value.allowedParticipants, `${label}.allowedParticipants`, {
      roleRequired: false,
    });
    if (!allowed.ok) return allowed;
    constraints.allowedParticipants = allowed.value;
  }
  const allParticipants = [...constraints.participants, ...(constraints.allowedParticipants || [])];
  if (allParticipants.length === 0) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} requires at least one allowed participant`);
  }
  const duplicate = duplicateId(allParticipants, 'participantId');
  if (duplicate) {
    return failure(COLLAB_ERROR_CODES.DUPLICATE_ID, `duplicate participantId in user constraints: ${duplicate}`);
  }

  if (Object.hasOwn(value, 'dependencies')) {
    const dependencies = normalizeDependencies(value.dependencies, `${label}.dependencies`);
    if (!dependencies.ok) return dependencies;
    constraints.dependencies = dependencies.value;
  }

  if (Object.hasOwn(value, 'allowedModes')) {
    const modes = stringArrayValue(value.allowedModes, `${label}.allowedModes`, { nonEmpty: true });
    if (!modes.ok) return modes;
    const unsupported = modes.value.find((mode) => !COLLAB_MODES.includes(mode));
    if (unsupported) {
      return failure(
        COLLAB_ERROR_CODES.UNSUPPORTED_MODE,
        `${label}.allowedModes contains unsupported mode: ${unsupported}`,
      );
    }
    constraints.allowedModes = modes.value;
  }

  for (const key of ['returnTo', 'acceptance']) {
    const error = assignString(constraints, value, key, label);
    if (error) return error;
  }
  if (constraints.returnTo && !['origin_chat', 'managed'].includes(constraints.returnTo)) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `${label}.returnTo must be "origin_chat" or "managed"`,
    );
  }
  return { ok: true, value: constraints };
};

const enumValue = (value, allowed, label, code = COLLAB_ERROR_CODES.INVALID_REQUEST) => {
  const read = stringValue(value, label);
  if (!read.ok) return read;
  if (!allowed.includes(read.value)) {
    return failure(code, `${label} must be one of: ${allowed.join(', ')}`);
  }
  return read;
};

const normalizeCancelEffectEvidence = (value, label) => {
  if (!isObject(value)) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, `${label} must be an object`, {
      path: label,
    });
  }
  const extra = unknownFields(value, CANCEL_EFFECT_EVIDENCE_FIELDS, label);
  if (extra) return extra;
  const evidence = {};
  if (Object.hasOwn(value, 'terminalStatus')) {
    const terminalStatus = enumValue(
      value.terminalStatus,
      COLLAB_TERMINAL_STATUSES,
      `${label}.terminalStatus`,
    );
    if (!terminalStatus.ok) return terminalStatus;
    evidence.terminalStatus = terminalStatus.value;
  }
  if (Object.hasOwn(value, 'source')) {
    const source = enumValue(
      value.source,
      COLLAB_TERMINAL_SOURCES,
      `${label}.source`,
    );
    if (!source.ok) return source;
    evidence.source = source.value;
  }
  for (const [key, maxLength] of [
    ['identifier', 512],
    ['processIdentifier', 512],
    ['adapterId', 256],
    ['reason', 2_000],
  ]) {
    if (!Object.hasOwn(value, key)) continue;
    const read = boundedStringValue(value[key], `${label}.${key}`, { maxLength });
    if (!read.ok) return read;
    evidence[key] = read.value;
  }
  return { ok: true, value: evidence };
};

const normalizeActionField = (action, field, value) => {
  switch (field) {
    case 'mode':
      return enumValue(value, COLLAB_MODES, 'mode', COLLAB_ERROR_CODES.UNSUPPORTED_MODE);
    case 'outcome':
      return enumValue(value, COLLAB_OUTCOMES, 'outcome');
    case 'decision':
      return enumValue(
        value,
        action === 'authorize' ? COLLAB_AUTHORIZATION_DECISIONS : COLLAB_CONFIRM_DECISIONS,
        'decision',
      );
    case 'task':
      return taskValue(value);
    case 'constraints':
      return normalizeConstraints(value);
    case 'participants':
      return normalizeParticipants(value, 'participants', { nonEmpty: true });
    case 'nodes':
      return normalizeNodes(value, 'nodes');
    case 'expectedPlanRevision':
      return integerValue(value, field, { min: 0 });
    case 'attempt':
      return integerValue(value, field, { min: 1 });
    case 'limit':
      return integerValue(value, field, { min: 1, max: 100 });
    case 'confirm':
      return booleanValue(value, field);
    case 'resolution':
      return enumValue(value, COLLAB_CANCEL_EFFECT_RESOLUTIONS, field);
    case 'evidence':
      return normalizeCancelEffectEvidence(value, field);
    case 'effectGeneration':
    case 'evidenceIdentifier':
      return boundedStringValue(value, field, { maxLength: field === 'effectGeneration' ? 256 : 512 });
    case 'body':
      return messageBodyValue(value, 'body');
    default:
      return stringValue(value, field);
  }
};

export const normalizeCollabRequest = (args) => {
  if (!isObject(args)) {
    const error = failure(COLLAB_ERROR_CODES.INVALID_REQUEST, 'arguments must be an object');
    return { ok: false, action: null, requestId: null, receipt: rejectedReceipt(null, error) };
  }

  const rawAction = args.action;
  if (typeof rawAction !== 'string' || rawAction.trim() === '') {
    const error = failure(COLLAB_ERROR_CODES.INVALID_REQUEST, 'action is required');
    return { ok: false, action: null, requestId: null, receipt: rejectedReceipt(null, error) };
  }
  const action = rawAction.trim();
  if (!COLLAB_PUBLIC_ACTIONS.includes(action)) {
    const error = failure(
      COLLAB_ERROR_CODES.UNSUPPORTED_ACTION,
      `unsupported relay_collab action: ${action}`,
      { action },
    );
    return {
      ok: false,
      action,
      requestId: typeof args.requestId === 'string' ? args.requestId : null,
      receipt: rejectedReceipt(action, error, args.requestId),
    };
  }

  const spec = ACTION_SPECS[action];
  const allowed = new Set(['root', 'action', ...spec.fields]);
  const extra = unknownFields(args, allowed, 'request');
  if (extra) {
    return {
      ok: false,
      action,
      requestId: typeof args.requestId === 'string' ? args.requestId : null,
      receipt: rejectedReceipt(action, extra, args.requestId),
    };
  }
  for (const key of spec.required) {
    const missing = requiredField(args, key, 'request');
    if (missing) {
      return {
        ok: false,
        action,
        requestId: typeof args.requestId === 'string' ? args.requestId : null,
        receipt: rejectedReceipt(action, missing, args.requestId),
      };
    }
  }

  const request = { action };
  if (Object.hasOwn(args, 'root')) {
    const root = stringValue(args.root, 'root');
    if (!root.ok) return { ok: false, action, requestId: null, receipt: rejectedReceipt(action, root) };
    request.root = root.value;
  }

  for (const field of spec.fields) {
    if (!Object.hasOwn(args, field)) continue;
    const read = normalizeActionField(action, field, args[field]);
    if (!read.ok) {
      return {
        ok: false,
        action,
        requestId: request.requestId || null,
        receipt: rejectedReceipt(action, read, request.requestId),
      };
    }
    request[field] = read.value;
  }

  return {
    ok: true,
    action,
    request,
    requestId: request.requestId || null,
  };
};

export const makeCollabReceipt = ({
  action = null,
  status,
  code = null,
  message = null,
  requestId = null,
  details = null,
}) => ({
  schemaVersion: COLLAB_SCHEMA_VERSION,
  action,
  status,
  code,
  error: code ? { code, message } : null,
  requestId,
  details,
});

const rejectedReceipt = (action, error, requestId = null) =>
  makeCollabReceipt({
    action,
    status: COLLAB_STATUSES.REJECTED,
    code: error.code,
    message: error.message,
    requestId: typeof requestId === 'string' && requestId.trim() ? requestId.trim() : null,
    details: error.details || null,
  });

const trustedIdentity = (context) => {
  const identity = isObject(context?.identity) ? context.identity : null;
  const trusted = context?.trustedChannel === true || context?.trusted === true;
  return identity && identity.authenticated === true && trusted ? identity : null;
};

const runState = (request, context) => {
  const run = isObject(context?.run) ? context.run : null;
  if (!run || run.runId !== request.runId) {
    return {
      run: null,
      error: failure(COLLAB_ERROR_CODES.NOT_FOUND, `run not found: ${request.runId}`),
    };
  }
  return { run, error: null };
};

const invalidStartGrant = (message) =>
  failure(COLLAB_ERROR_CODES.START_GRANT_INVALID, message);

const validateInitiatorStartGrant = (request, identity, context) => {
  const grant = context?.startGrant;
  if (!isObject(grant)) {
    return failure(
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      'initiator start requires a user-bound startGrant',
    );
  }
  const extra = unknownFields(grant, START_GRANT_FIELDS, 'startGrant');
  if (extra) return invalidStartGrant(extra.message);
  for (const key of START_GRANT_FIELDS) {
    const missing = requiredField(grant, key, 'startGrant');
    if (missing) return invalidStartGrant(missing.message);
  }

  const userId = stringValue(grant.userId, 'startGrant.userId');
  if (!userId.ok) return invalidStartGrant(userId.message);
  const initiatorId = stringValue(grant.initiatorId, 'startGrant.initiatorId');
  if (!initiatorId.ok) return invalidStartGrant(initiatorId.message);
  const controlRoot = stringValue(grant.controlRoot, 'startGrant.controlRoot');
  if (!controlRoot.ok) return invalidStartGrant(controlRoot.message);
  const constraintsDigest = stringValue(
    grant.constraintsDigest,
    'startGrant.constraintsDigest',
  );
  if (!constraintsDigest.ok) return invalidStartGrant(constraintsDigest.message);
  const expiresAt = integerValue(grant.expiresAt, 'startGrant.expiresAt', { min: 0 });
  if (!expiresAt.ok) return invalidStartGrant(expiresAt.message);
  const generation = integerValue(grant.generation, 'startGrant.generation', { min: 1 });
  if (!generation.ok) return invalidStartGrant(generation.message);
  const snapshot = normalizeConstraints(grant.constraints, 'startGrant.constraints');
  if (!snapshot.ok) return invalidStartGrant(snapshot.message);

  if (
    initiatorId.value !== identity.id
    || controlRoot.value !== request.root
    || !request.constraints
    || canonicalJson(snapshot.value) !== canonicalJson(request.constraints)
  ) {
    return invalidStartGrant(
      'startGrant must bind the same user-approved initiator, controlRoot, and immutable constraints',
    );
  }
  if (constraintsDigest.value !== collabConstraintsDigest(snapshot.value)) {
    return invalidStartGrant('startGrant.constraintsDigest does not match its constraints snapshot');
  }
  const now = Number.isFinite(context?.now) ? context.now : Date.now();
  if (now >= expiresAt.value) {
    return failure(
      COLLAB_ERROR_CODES.START_GRANT_EXPIRED,
      'startGrant has expired; request fresh user authorization',
    );
  }
  if (
    context?.requireStartGrantProof === true
    && (
      typeof context.verifyStartGrant !== 'function'
      || context.verifyStartGrant({
        grant,
        identity,
        request,
        controlRoot: request.root,
      }) !== true
    )
  ) {
    return failure(
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      'startGrant was not issued by the protected broker channel',
    );
  }
  return null;
};

const initiatorIdOf = (run) => run.initiatorId || run.initiator?.id || null;

const participantIdOf = (identity) => identity.participantId || identity.id;

const memberParticipantIds = (run) => {
  if (Array.isArray(run.participants)) {
    return new Set(run.participants.map((item) => item.participantId || item.id).filter(Boolean));
  }
  const constraints = run.constraints;
  if (Array.isArray(constraints?.participants)) {
    return new Set(constraints.participants.map((item) => item.participantId).filter(Boolean));
  }
  return new Set();
};

const authorizeRequest = (request, context) => {
  const identity = trustedIdentity(context);
  if (!identity) {
    return failure(
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      'trusted authenticated identity is required',
    );
  }

  if (request.action === 'start') {
    if (identity.kind === 'user') return null;
    if (identity.kind === 'initiator') {
      return validateInitiatorStartGrant(request, identity, context);
    }
    return failure(
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      'only a trusted user or a user-authorized initiator may start a collaboration run',
    );
  }

  const { run, error } = runState(request, context);
  if (error) return error;
  const initiatorId = initiatorIdOf(run);

  if (request.action === 'authorize') {
    if (identity.kind !== 'user') {
      return failure(
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        'only the trusted user channel may write approvals',
      );
    }
    return null;
  }

  if (
    ['plan', 'confirm'].includes(request.action)
    && (identity.kind !== 'initiator' || identity.id !== initiatorId)
  ) {
    return failure(
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      `${request.action} must be called by the bound initiator`,
    );
  }

  if (request.action === 'report') {
    const participantId = participantIdOf(identity);
    if (identity.kind !== 'participant' || !memberParticipantIds(run).has(participantId)) {
      return failure(
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        'report must be called by a bound participant',
      );
    }
  }

  if (['status', 'send', 'inbox'].includes(request.action)) {
    const participantId = participantIdOf(identity);
    const initiatorAccess = ['user', 'initiator'].includes(identity.kind)
      && identity.id === initiatorId;
    const participantAccess = identity.kind === 'participant'
      && participantId !== initiatorId
      && memberParticipantIds(run).has(participantId);
    if (!initiatorAccess && !participantAccess) {
      return failure(COLLAB_ERROR_CODES.UNAUTHORIZED, 'identity is not a member of this run');
    }
  }

  if (['resume', 'cancel', 'resolve_cancel_effect'].includes(request.action)) {
    const allowed =
      identity.kind === 'user'
      || (identity.kind === 'initiator' && identity.id === initiatorId);
    if (!allowed) {
      return failure(COLLAB_ERROR_CODES.UNAUTHORIZED, 'identity may not resume or cancel this run');
    }
  }
  return null;
};

const duplicateId = (items, key) => {
  const seen = new Set();
  for (const item of items || []) {
    if (seen.has(item[key])) return item[key];
    seen.add(item[key]);
  }
  return null;
};

const capabilityFor = (context, adapterId) => {
  const capabilities = context?.capabilities;
  if (Array.isArray(capabilities)) {
    const capability = capabilities.find((item) => item?.adapterId === adapterId);
    return capability || null;
  }
  if (isObject(capabilities) && capabilities[adapterId]) {
    return {
      ...capabilities[adapterId],
      adapterId,
    };
  }
  return null;
};

const validateCapabilitySelection = (selection, context, label) => {
  if (!selection.model && !selection.effort) return null;
  const rawCapability = capabilityFor(context, selection.adapterId);
  const normalized = normalizeAdapterCapability(rawCapability);
  if (!normalized.ok) {
    return failure(
      COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
      `${label} requires a complete capability profile with evidence and required operations`,
    );
  }
  const capability = normalized.capability;
  if (capability.verified !== true) {
    return failure(
      COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
      `${label} capability profile is not verified`,
    );
  }
  const selectedModel = selection.model || capability.defaultModel;
  if (selection.model) {
    const models = capability.models || [];
    if (!models.includes(selection.model)) {
      return failure(
        COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
        `${label} model is not supported by the verified adapter profile: ${selection.model}`,
      );
    }
  }
  if (selection.effort && !selectedModel) {
    return failure(
      COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
      `${label} effort requires a trusted effective default model`,
    );
  }
  if (selection.effort) {
    const efforts = capability.modelEfforts?.[selectedModel] || capability.efforts || [];
    if (capability.supportsEffort !== true || !efforts.includes(selection.effort)) {
      return failure(
        COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
        `${label} effort is not supported by the selected model; pause instead of using an unverified value`,
      );
    }
    if (
      Array.isArray(capability.effectiveConfigurations)
      && !capability.effectiveConfigurations.some(
        (configuration) =>
          configuration.model === selectedModel
          && configuration.effort === selection.effort,
      )
    ) {
      return failure(
        COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
        `${label} model/effort combination has no measured effective-configuration evidence`,
      );
    }
  }
  return null;
};

const segmentMatches = (pattern, value) => {
  if (!pattern.includes('*')) return pattern === value;
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${escaped}$`).test(value);
};

const candidateSegmentWithin = (allowed, candidate) => {
  if (candidate === allowed || allowed === '*') return candidate !== '**';
  if (candidate.includes('*')) return false;
  return segmentMatches(allowed, candidate);
};

const scopeWithin = (candidate, allowed) => {
  if (allowed === '**' || candidate === allowed) return true;
  const allowedSegments = allowed.split('/');
  const candidateSegments = candidate.split('/');
  if (allowedSegments.at(-1) === '**') {
    const prefix = allowedSegments.slice(0, -1);
    if (candidateSegments.length < prefix.length) return false;
    return prefix.every((segment, index) =>
      candidateSegmentWithin(segment, candidateSegments[index]),
    );
  }
  if (candidateSegments.includes('**') || candidateSegments.length !== allowedSegments.length) {
    return false;
  }
  return allowedSegments.every((segment, index) =>
    candidateSegmentWithin(segment, candidateSegments[index]),
  );
};

const scopesWithin = (candidateScopes, allowedScopes) => {
  const allowed = Array.isArray(allowedScopes) ? allowedScopes : [];
  return (candidateScopes || []).every((scope) =>
    allowed.some((allowedScope) => scopeWithin(scope, allowedScope)),
  );
};

export const collabWriteScopeAllows = (writeScope, normalizedPath) => {
  const scopes = normalizeScopeArray(writeScope, 'writeScope');
  return scopes.ok && scopesWithin([normalizedPath], scopes.value);
};

const findCycle = (nodes) => {
  const indegree = new Map();
  const outgoing = new Map(nodes.map((node) => [node.nodeId, []]));
  for (const node of nodes) indegree.set(node.nodeId, 0);
  for (const node of nodes) {
    for (const dependency of new Set([...(node.dependsOn || []), ...(node.inputRefs || [])])) {
      if (!outgoing.has(dependency)) continue;
      outgoing.get(dependency).push(node.nodeId);
      indegree.set(node.nodeId, indegree.get(node.nodeId) + 1);
    }
  }
  const queue = [];
  for (const [nodeId, count] of indegree) {
    if (count === 0) queue.push(nodeId);
  }
  let visited = 0;
  while (queue.length > 0) {
    const nodeId = queue.shift();
    visited += 1;
    for (const next of outgoing.get(nodeId) || []) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  return visited === nodes.length ? null : 'dependency cycle';
};

const validateStart = (request, context) => {
  if (request.mode === 'worktree' && !request.task) {
    return failure(COLLAB_ERROR_CODES.INVALID_REQUEST, 'worktree mode requires task');
  }
  const constraints = request.constraints;
  const requestedParticipants = [
    ...constraints.participants,
    ...(constraints.allowedParticipants || []),
  ];
  if (requestedParticipants.some((participant) => (
    participant.participantId === context?.identity?.id
  ))) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'participantId must not collide with the run initiator identity',
    );
  }
  if (constraints.allowedModes && !constraints.allowedModes.includes(request.mode)) {
    return failure(
      COLLAB_ERROR_CODES.UNSUPPORTED_MODE,
      `mode ${request.mode} is outside the user-approved allowedModes`,
    );
  }
  const participantIds = new Set(
    constraints.participants.map((participant) => participant.participantId),
  );
  for (const dependency of constraints.dependencies || []) {
    if (!participantIds.has(dependency.before) || !participantIds.has(dependency.after)) {
      return failure(
        COLLAB_ERROR_CODES.UNKNOWN_REFERENCE,
        `constraints dependency references an unknown participant: ${dependency.before} -> ${dependency.after}`,
      );
    }
  }
  for (let index = 0; index < constraints.participants.length; index += 1) {
    const unsupported = validateCapabilitySelection(
      constraints.participants[index],
      context,
      `constraints.participants[${index}]`,
    );
    if (unsupported) return unsupported;
  }
  return null;
};

const constraintMap = (constraints) => new Map([
  ...constraints.participants.map((participant) => [participant.participantId, participant]),
  ...(constraints.allowedParticipants || []).map((participant) => [
    participant.participantId,
    { ...participant, writeScope: participant.writeScope || [] },
  ]),
]);

const hasParticipantDependencyPath = (nodes, before, after) => {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const downstream = new Map(nodes.map((node) => [node.nodeId, []]));
  for (const node of nodes) {
    for (const dependency of new Set([...(node.dependsOn || []), ...(node.inputRefs || [])])) {
      downstream.get(dependency)?.push(node.nodeId);
    }
  }
  const queue = nodes.filter((node) => node.participantId === before).map((node) => node.nodeId);
  const visited = new Set();
  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    if (byId.get(nodeId)?.participantId === after) return true;
    queue.push(...(downstream.get(nodeId) || []));
  }
  return false;
};

const validatePlan = (request, context) => {
  const { run } = runState(request, context);
  if (request.expectedPlanRevision !== run.planRevision) {
    return failure(
      COLLAB_ERROR_CODES.VERSION_CONFLICT,
      `expectedPlanRevision ${request.expectedPlanRevision} does not match ${run.planRevision}`,
    );
  }
  const constraintsRead = normalizeConstraints(run.constraints);
  if (!constraintsRead.ok) return constraintsRead;
  const constraints = constraintsRead.value;
  const allowed = constraintMap(constraints);

  const duplicateParticipant = duplicateId(request.participants, 'participantId');
  if (duplicateParticipant) {
    return failure(
      COLLAB_ERROR_CODES.DUPLICATE_ID,
      `duplicate participantId in plan: ${duplicateParticipant}`,
    );
  }
  if (request.participants.some((participant) => (
    participant.participantId === initiatorIdOf(run)
  ))) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'participantId must not collide with the run initiator identity',
    );
  }
  const planIds = new Set(request.participants.map((participant) => participant.participantId));
  for (const participant of request.participants) {
    const fixed = allowed.get(participant.participantId);
    if (!fixed) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `participant ${participant.participantId} is not in the user constraints`,
      );
    }
    if (fixed.role !== undefined && participant.role !== fixed.role) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `participant ${participant.participantId} role overrides the user constraint`,
      );
    }
    if (participant.adapterId !== fixed.adapterId) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `participant ${participant.participantId} adapter overrides the user constraint`,
      );
    }
    for (const key of ['name', 'model', 'effort']) {
      if (fixed[key] !== undefined && participant[key] !== fixed[key]) {
        return failure(
          COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
          `participant ${participant.participantId} ${key} overrides the user constraint`,
        );
      }
    }
    if (participant.sessionRef && participant.sessionRef !== fixed.sessionRef) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `participant ${participant.participantId} may only use a user-authorized session reference`,
      );
    }
    if (fixed.writeScope && !scopesWithin(participant.writeScope || [], fixed.writeScope)) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `participant ${participant.participantId} writeScope exceeds the user constraint`,
      );
    }
    const unsupported = validateCapabilitySelection(
      participant,
      context,
      `participant ${participant.participantId}`,
    );
    if (unsupported) return unsupported;
  }
  for (const { participantId } of constraints.participants) {
    if (!planIds.has(participantId)) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `required user-constrained participant is missing from plan: ${participantId}`,
      );
    }
  }

  const duplicateNode = duplicateId(request.nodes, 'nodeId');
  if (duplicateNode) {
    return failure(COLLAB_ERROR_CODES.DUPLICATE_ID, `duplicate nodeId in plan: ${duplicateNode}`);
  }
  const nodeIds = new Set(request.nodes.map((node) => node.nodeId));
  const participants = new Map(
    request.participants.map((participant) => [participant.participantId, participant]),
  );
  for (const node of request.nodes) {
    const participant = participants.get(node.participantId);
    if (!participant) {
      return failure(
        COLLAB_ERROR_CODES.UNKNOWN_REFERENCE,
        `node ${node.nodeId} references unknown participant ${node.participantId}`,
      );
    }
    if (node.role && node.role !== participant.role) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `node ${node.nodeId} role overrides the user-constrained role`,
      );
    }
    for (const dependency of node.dependsOn) {
      if (!nodeIds.has(dependency)) {
        return failure(
          COLLAB_ERROR_CODES.UNKNOWN_REFERENCE,
          `node ${node.nodeId} depends on unknown node ${dependency}`,
        );
      }
    }
    for (const inputRef of node.inputRefs) {
      if (!nodeIds.has(inputRef)) {
        return failure(
          COLLAB_ERROR_CODES.UNKNOWN_REFERENCE,
          `node ${node.nodeId} references unknown input ${inputRef}`,
        );
      }
    }
    const fixed = allowed.get(node.participantId);
    for (const key of ['model', 'effort']) {
      if (fixed?.[key] !== undefined && node[key] !== undefined && node[key] !== fixed[key]) {
        return failure(
          COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
          `node ${node.nodeId} ${key} overrides the user-constrained value`,
        );
      }
    }
    if (fixed?.writeScope && !scopesWithin(node.writeScope, fixed.writeScope)) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `node ${node.nodeId} writeScope exceeds the user constraint`,
      );
    }
    const unsupported = validateCapabilitySelection(
      { ...participant, model: node.model || participant.model, effort: node.effort || participant.effort },
      context,
      `node ${node.nodeId}`,
    );
    if (unsupported) return unsupported;
  }

  const cycle = findCycle(request.nodes);
  if (cycle) return failure(COLLAB_ERROR_CODES.GRAPH_CYCLE, 'task graph must be a DAG');
  for (const dependency of constraints.dependencies || []) {
    if (!hasParticipantDependencyPath(request.nodes, dependency.before, dependency.after)) {
      return failure(
        COLLAB_ERROR_CODES.USER_CONSTRAINT_VIOLATION,
        `task graph removes the user-required dependency ${dependency.before} -> ${dependency.after}`,
      );
    }
  }
  return null;
};

const turnsOf = (run) => {
  if (Array.isArray(run.turns)) return run.turns;
  if (isObject(run.turns)) return Object.values(run.turns);
  return [];
};

const validateReport = (request, context) => {
  const { run } = runState(request, context);
  const turns = turnsOf(run);
  const current = turns.find((turn) => turn?.status === 'active' && turn.nodeId === request.nodeId);
  if (!current || current.turnId !== request.turnId || current.attempt !== request.attempt) {
    return failure(
      COLLAB_ERROR_CODES.STALE_TURN,
      `report does not match the active turn for node ${request.nodeId}`,
    );
  }
  const identity = trustedIdentity(context);
  if (participantIdOf(identity) !== current.participantId) {
    return failure(
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      'report participant does not own the active turn',
    );
  }
  return null;
};

const candidatesOf = (run) => {
  if (Array.isArray(run.candidates)) return run.candidates;
  if (isObject(run.candidates)) return Object.values(run.candidates);
  return [];
};

const validateConfirm = (request, context) => {
  const { run } = runState(request, context);
  const candidate = candidatesOf(run).find((item) => item?.candidateId === request.candidateId);
  if (!candidate) {
    return failure(
      COLLAB_ERROR_CODES.NOT_FOUND,
      `candidate not found: ${request.candidateId}`,
    );
  }
  if (run.currentCandidateId !== request.candidateId) {
    return failure(
      COLLAB_ERROR_CODES.CANDIDATE_CHANGED,
      'candidate is no longer the current candidate for this run',
    );
  }
  const confirmedReplay =
    candidate.status === 'confirmed'
    && request.decision === 'accept'
    && context?.confirmation?.candidateId === candidate.candidateId
    && context.confirmation.evidenceDigest === request.evidenceDigest
    && context.confirmation.planRevision === run.planRevision;
  if (candidate.status !== 'frozen' && !confirmedReplay) {
    return failure(
      COLLAB_ERROR_CODES.CANDIDATE_NOT_FROZEN,
      'confirm requires a candidate with status=frozen',
    );
  }
  if (candidate.evidenceDigest !== request.evidenceDigest) {
    return failure(
      COLLAB_ERROR_CODES.CANDIDATE_CHANGED,
      'candidate evidence changed after review; refresh the exact candidate before confirming',
    );
  }
  if (
    candidate.planRevision !== undefined
    && run.planRevision !== undefined
    && candidate.planRevision !== run.planRevision
  ) {
    return failure(
      COLLAB_ERROR_CODES.CANDIDATE_CHANGED,
      'candidate plan revision is stale',
    );
  }
  return null;
};

const validateSend = (request, context) => {
  const { run } = runState(request, context);
  const knownRecipients = memberParticipantIds(run);
  knownRecipients.add(initiatorIdOf(run));
  if (!knownRecipients.has(request.to)) {
    return failure(
      COLLAB_ERROR_CODES.UNKNOWN_REFERENCE,
      `send recipient is not bound to this run: ${request.to}`,
    );
  }
  return null;
};

const validateInbox = (request, context) => {
  const { run } = runState(request, context);
  const identity = trustedIdentity(context);
  const knownRecipients = memberParticipantIds(run);
  knownRecipients.add(initiatorIdOf(run));
  if (!knownRecipients.has(request.recipient)) {
    return failure(
      COLLAB_ERROR_CODES.UNKNOWN_REFERENCE,
      `inbox recipient is not bound to this run: ${request.recipient}`,
    );
  }
  const initiatorAccess = ['user', 'initiator'].includes(identity.kind)
    && identity.id === initiatorIdOf(run);
  const participantAccess = identity.kind === 'participant'
    && participantIdOf(identity) !== initiatorIdOf(run)
    && request.recipient === participantIdOf(identity);
  if (!initiatorAccess && !participantAccess) {
    return failure(
      COLLAB_ERROR_CODES.UNAUTHORIZED,
      'participant may only read its own relay_collab inbox',
    );
  }
  return null;
};

const validateResolveCancelEffect = (request) => {
  if (request.confirm !== true) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'resolve_cancel_effect requires confirm: true',
    );
  }
  if (request.resolution === 'not_entered') {
    if (!Object.hasOwn(request, 'evidenceIdentifier')) {
      return failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'not_entered resolution requires evidenceIdentifier',
      );
    }
    if (Object.hasOwn(request, 'evidence')) {
      return failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'not_entered resolution must not provide terminal evidence',
      );
    }
    return null;
  }
  const evidence = request.evidence;
  if (
    !evidence
    || !Object.hasOwn(evidence, 'terminalStatus')
    || !Object.hasOwn(evidence, 'source')
    || (
      !Object.hasOwn(evidence, 'identifier')
      && !Object.hasOwn(request, 'evidenceIdentifier')
    )
  ) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `${request.resolution} resolution requires terminalStatus, source, and identifier evidence`,
    );
  }
  if (
    request.resolution === 'isolated'
    && Object.hasOwn(evidence, 'processIdentifier')
  ) {
    return failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'isolated resolution must not provide a processIdentifier',
    );
  }
  return null;
};

const validateSemantics = (request, context) => {
  switch (request.action) {
    case 'start':
      return validateStart(request, context);
    case 'plan':
      return validatePlan(request, context);
    case 'report':
      return validateReport(request, context);
    case 'confirm':
      return validateConfirm(request, context);
    case 'send':
      return validateSend(request, context);
    case 'inbox':
      return validateInbox(request, context);
    case 'resolve_cancel_effect':
      return validateResolveCancelEffect(request);
    case 'status':
    case 'authorize':
    case 'resume':
    case 'cancel':
      return null;
    default:
      return failure(
        COLLAB_ERROR_CODES.UNSUPPORTED_ACTION,
        `unsupported relay_collab action: ${request.action}`,
      );
  }
};

const canonicalValue = (value) => {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, canonicalValue(value[key])]),
  );
};

const canonicalJson = (value) => JSON.stringify(canonicalValue(value));

export const collabConstraintsDigest = (constraints) =>
  `sha256:${createHash('sha256').update(canonicalJson(constraints)).digest('hex')}`;

// Only exact, user-bound roles require a verdict. A delivered report can be
// accepted as a message while still vetoing the candidate.
export const isReviewRole = (role) => role === 'review' || role === 'reviewer';

// A label that merely looks like one of those roles (`Review`, `code-reviewer`,
// `plan-audit-verify-review`) leaves the gate off. Plan receipts say so instead of
// letting the difference pass unnoticed.
const REVIEW_LABEL_RE = /(^|[^A-Za-z])review(s|er|ers|ed|ing)?([^A-Za-z]|$)/i;

export const reviewRoleWarnings = (participants) => (participants || [])
  .filter(participant => typeof participant?.role === 'string'
    && !isReviewRole(participant.role)
    && REVIEW_LABEL_RE.test(participant.role))
  .map(participant => `participant ${participant.participantId} has role ${JSON.stringify(participant.role)}: `
    + 'independent review is not required; declare the exact role "review" or "reviewer" to require it');

// Optional flags must be booleans when present. Only false permits acceptance.
const clearReviewFlags = value => ['blocking', 'isError'].every(key =>
  !Object.hasOwn(value, key) || value[key] === false);

export const candidateReview = (run, candidate) => {
  // The verdict only means something for the run's current, frozen or confirmed
  // candidate. Every caller checks this first; repeating it here keeps a new call
  // site from borrowing the gate's verdict for a stale or mutable candidate.
  if (
    !candidate
    || candidate.candidateId !== run.currentCandidateId
    || !['frozen', 'confirmed'].includes(candidate.status)
  ) {
    return { error: 'review target is not the current frozen or confirmed candidate' };
  }
  const reports = [];
  const ids = new Set([...(run.constraints?.participants || []), ...(run.participants || [])]
    .filter(participant => isReviewRole(participant.role))
    .map(participant => participant.participantId));
  for (const id of ids) {
    const reject = (reason) => ({ error: `reviewer ${id}: ${reason}` });
    const nodes = (run.nodes || []).filter(node => node.participantId === id);
    if (!nodes.length || !candidate.integrationResultId || id === run.managedInitiator?.participant?.adapterBinding) {
      return reject('missing independent review');
    }
    for (const node of nodes) {
      const results = (run.results || []).filter(result =>
        result.nodeId === node.nodeId && result.nodeRevision === node.nodeRevision
        && result.participantId === id && result.status === 'accepted');
      if (results.length !== 1 || node.status !== 'completed' || node.writeScope?.length) {
        return reject('expected one current read-only report');
      }
      const [report] = results;
      const input = report.inputSnapshot;
      if (!input?.reviewCandidate || report.runId !== run.runId || report.resultId === candidate.integrationResultId
        || input.planRevision !== run.planRevision
        || input.reviewCandidate.candidateId !== candidate.candidateId
        || input.reviewCandidate.approvalDigest !== candidate.approvalDigest
        // Reports dispatched before a field was recorded carry neither value.
        || (input.reviewCandidate.treeSha !== undefined
          && input.reviewCandidate.treeSha !== (candidate.treeSha || null))
        || (input.reviewCandidate.evidenceDigest !== undefined
          && input.reviewCandidate.evidenceDigest !== candidate.evidenceDigest)
        || !input.dependencyVersions?.some(dep => dep.resultId === candidate.integrationResultId)) {
        return reject('review must depend on the current frozen integration result');
      }
      const body = report.body;
      if (!['MERGEABLE', 'pass'].includes(body?.verdict) || !clearReviewFlags(body)
        || (body.findings !== undefined && (!Array.isArray(body.findings)
          || body.findings.some(item => !['P2', 'P3'].includes(item?.severity) || !clearReviewFlags(item))))) {
        return reject('verdict missing, negative or contains blocking findings; revise and review again');
      }
      reports.push(report);
    }
  }
  return reports.length ? { digest: collabConstraintsDigest(reports) } : {};
};

export const assertConfirmedReview = (run, candidate, confirmation, fail) => {
  const review = candidateReview(run, candidate);
  if (review.error || review.digest !== confirmation.reviewDigest) {
    fail('review_required', review.error || 'review evidence changed after confirmation');
  }
};

// Provider actions are immutable evidence. Hash them exactly as emitted instead
// of applying path, argument, or content normalization first.
export const collabProviderActionDigest = (action) =>
  `sha256:${createHash('sha256').update(canonicalJson(action)).digest('hex')}`;

export const collabRequestDigest = (request) =>
  `sha256:${createHash('sha256').update(canonicalJson(request)).digest('hex')}`;

export const collabIdempotencyKey = ({ controlRoot, identity, request }) => {
  const stableIdentity = identity?.authenticated === true
    ? {
        kind: identity.kind || null,
        id: identity.id || null,
        participantId: identity.participantId || null,
        adapterId: identity.adapterId || null,
      }
    : null;
  const scope = request?.action === 'start'
    ? {
        mode: request.mode || null,
        task: request.task || null,
      }
    : {
        runId: request?.runId || null,
      };
  return createHash('sha256')
    .update(
      canonicalJson({
        schemaVersion: COLLAB_SCHEMA_VERSION,
        controlRoot,
        identity: stableIdentity,
        action: request?.action || null,
        scope,
        requestId: request?.requestId || null,
      }),
    )
    .digest('hex');
};

export const validateCollabRequestAuthorization = (args, context = {}) => {
  const normalized = normalizeCollabRequest(args);
  if (!normalized.ok) return normalized.receipt;

  const authorizationError = authorizeRequest(normalized.request, context);
  if (authorizationError) {
    return rejectedReceipt(normalized.action, authorizationError, normalized.requestId);
  }

  const run = isObject(context.run) ? context.run : null;
  const idempotencyKey = collabIdempotencyKey({
    controlRoot: run?.controlRoot || normalized.request.root || '',
    identity: trustedIdentity(context),
    request: normalized.request,
  });
  return makeCollabReceipt({
    action: normalized.action,
    status: COLLAB_STATUSES.VALIDATED,
    requestId: normalized.requestId,
    details: {
      request: normalized.request,
      idempotencyKey,
    },
  });
};

export const validateCollabRequest = (args, context = {}) => {
  const authorized = validateCollabRequestAuthorization(args, context);
  if (authorized.status !== COLLAB_STATUSES.VALIDATED) return authorized;

  const request = authorized.details.request;
  const semanticError = validateSemantics(request, context);
  if (semanticError) {
    return rejectedReceipt(request.action, semanticError, request.requestId);
  }
  return authorized;
};

export const normalizeAdapterCapability = (value) => {
  if (!isObject(value)) {
    const receipt = rejectedReceipt(
      null,
      failure(COLLAB_ERROR_CODES.INVALID_REQUEST, 'adapter capability must be an object'),
    );
    return { ok: false, receipt };
  }
  const extra = unknownFields(value, CAPABILITY_FIELDS, 'capability');
  if (extra) return { ok: false, receipt: rejectedReceipt(null, extra) };

  const adapterId = requiredField(value, 'adapterId', 'capability');
  const version = requiredField(value, 'version', 'capability');
  const evidenceRef = requiredField(value, 'evidenceRef', 'capability');
  const operations = requiredField(value, 'operations', 'capability');
  if (adapterId || version || evidenceRef || operations) {
    const error = adapterId || version || evidenceRef || operations;
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  const normalized = {};
  for (const key of ['adapterId', 'version', 'evidenceRef']) {
    const read = stringValue(value[key], `capability.${key}`);
    if (!read.ok) return { ok: false, receipt: rejectedReceipt(null, read) };
    normalized[key] = read.value;
  }
  if (typeof value.verified !== 'boolean') {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'capability.verified must be a boolean',
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  normalized.verified = value.verified;
  const readOperations = stringArrayValue(value.operations, 'capability.operations');
  if (!readOperations.ok) {
    return { ok: false, receipt: rejectedReceipt(null, readOperations) };
  }
  const unsupported = readOperations.value.find((operation) => !OBSERVABLE_ADAPTER_OPERATIONS.includes(operation));
  if (unsupported) {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `unsupported adapter operation: ${unsupported}`,
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  const missingRequiredOperation = REQUIRED_CAPABILITY_OPERATIONS.find(
    (operation) => !readOperations.value.includes(operation),
  );
  if (!readOperations.value.includes('probe')) {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'capability.operations is missing required operation: probe',
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  if (normalized.verified === true && missingRequiredOperation) {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      `capability.operations is missing required operation: ${missingRequiredOperation}`,
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  normalized.operations = readOperations.value;
  for (const key of ['transport', 'catalogEvidenceRef', 'configurationEvidenceRef']) {
    if (!Object.hasOwn(value, key)) continue;
    const read = stringValue(value[key], `capability.${key}`);
    if (!read.ok) return { ok: false, receipt: rejectedReceipt(null, read) };
    normalized[key] = read.value;
  }
  if (normalized.verified === true && normalized.version === 'unknown') {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'verified capability.version must identify the measured official version',
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  if (Object.hasOwn(value, 'authentication')) {
    const authentication = value.authentication;
    if (typeof authentication === 'string') {
      const read = stringValue(authentication, 'capability.authentication');
      if (!read.ok) return { ok: false, receipt: rejectedReceipt(null, read) };
      normalized.authentication = { status: read.value };
    } else if (isObject(authentication)) {
      const allowedAuthenticationFields = new Set(['status', 'evidenceRef']);
      const extraAuthentication = unknownFields(
        authentication,
        allowedAuthenticationFields,
        'capability.authentication',
      );
      if (extraAuthentication) {
        return { ok: false, receipt: rejectedReceipt(null, extraAuthentication) };
      }
      const status = stringValue(
        authentication.status,
        'capability.authentication.status',
      );
      if (!status.ok) {
        return { ok: false, receipt: rejectedReceipt(null, status) };
      }
      const normalizedAuthentication = { status: status.value };
      if (Object.hasOwn(authentication, 'evidenceRef')) {
        const authenticationEvidence = stringValue(
          authentication.evidenceRef,
          'capability.authentication.evidenceRef',
        );
        if (!authenticationEvidence.ok) {
          return { ok: false, receipt: rejectedReceipt(null, authenticationEvidence) };
        }
        normalizedAuthentication.evidenceRef = authenticationEvidence.value;
      }
      normalized.authentication = normalizedAuthentication;
    } else {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'capability.authentication must be a non-empty string or object',
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
  }
  if (Object.hasOwn(value, 'models')) {
    const models = stringArrayValue(value.models, 'capability.models', { nonEmpty: true });
    if (!models.ok) return { ok: false, receipt: rejectedReceipt(null, models) };
    normalized.models = models.value;
  }
  if (Object.hasOwn(value, 'supportsEffort')) {
    if (typeof value.supportsEffort !== 'boolean') {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'capability.supportsEffort must be a boolean',
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
    normalized.supportsEffort = value.supportsEffort;
  }
  if (Object.hasOwn(value, 'efforts')) {
    const efforts = stringArrayValue(value.efforts, 'capability.efforts', { nonEmpty: true });
    if (!efforts.ok) return { ok: false, receipt: rejectedReceipt(null, efforts) };
    normalized.efforts = efforts.value;
  }
  if (Object.hasOwn(value, 'modelEfforts')) {
    if (!isObject(value.modelEfforts) || Object.keys(value.modelEfforts).length === 0) {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'capability.modelEfforts must be a non-empty object',
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
    const modelEfforts = {};
    const seenModels = new Set();
    for (const [model, efforts] of Object.entries(value.modelEfforts)) {
      const readModel = dynamicKeyValue(model, 'capability.modelEfforts model');
      if (!readModel.ok) {
        return { ok: false, receipt: rejectedReceipt(null, readModel) };
      }
      if (seenModels.has(readModel.value)) {
        const error = failure(
          COLLAB_ERROR_CODES.INVALID_REQUEST,
          `capability.modelEfforts contains a duplicate model key after normalization: ${readModel.value}`,
          { path: 'capability.modelEfforts', key: readModel.value },
        );
        return { ok: false, receipt: rejectedReceipt(null, error) };
      }
      seenModels.add(readModel.value);
      const readEfforts = stringArrayValue(
        efforts,
        `capability.modelEfforts.${readModel.value}`,
      );
      if (!readEfforts.ok) {
        return { ok: false, receipt: rejectedReceipt(null, readEfforts) };
      }
      modelEfforts[readModel.value] = readEfforts.value;
    }
    normalized.modelEfforts = modelEfforts;
    normalized.models ||= Object.keys(modelEfforts);
  }
  if (Object.hasOwn(value, 'defaultModel')) {
    const defaultModel = stringValue(value.defaultModel, 'capability.defaultModel');
    if (!defaultModel.ok) {
      return { ok: false, receipt: rejectedReceipt(null, defaultModel) };
    }
    normalized.defaultModel = defaultModel.value;
  }
  if (value.defaultEffort !== undefined && value.defaultEffort !== null) {
    const defaultEffort = stringValue(value.defaultEffort, 'capability.defaultEffort');
    if (!defaultEffort.ok) {
      return { ok: false, receipt: rejectedReceipt(null, defaultEffort) };
    }
    normalized.defaultEffort = defaultEffort.value;
  }
  if (Object.hasOwn(value, 'effectiveConfigurations')) {
    if (!Array.isArray(value.effectiveConfigurations)) {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'capability.effectiveConfigurations must be an array',
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
    const effectiveConfigurations = [];
    for (let index = 0; index < value.effectiveConfigurations.length; index += 1) {
      const configuration = value.effectiveConfigurations[index];
      const label = `capability.effectiveConfigurations[${index}]`;
      if (!isObject(configuration)) {
        const error = failure(
          COLLAB_ERROR_CODES.INVALID_REQUEST,
          `${label} must be an object`,
        );
        return { ok: false, receipt: rejectedReceipt(null, error) };
      }
      const extraConfiguration = unknownFields(
        configuration,
        EFFECTIVE_CONFIGURATION_FIELDS,
        label,
      );
      if (extraConfiguration) {
        return { ok: false, receipt: rejectedReceipt(null, extraConfiguration) };
      }
      const model = stringValue(configuration.model, `${label}.model`);
      if (!model.ok) return { ok: false, receipt: rejectedReceipt(null, model) };
      let effort = null;
      if (configuration.effort !== undefined && configuration.effort !== null) {
        const readEffort = stringValue(configuration.effort, `${label}.effort`);
        if (!readEffort.ok) {
          return { ok: false, receipt: rejectedReceipt(null, readEffort) };
        }
        effort = readEffort.value;
      }
      const evidence = stringValue(configuration.evidenceRef, `${label}.evidenceRef`);
      if (!evidence.ok) {
        return { ok: false, receipt: rejectedReceipt(null, evidence) };
      }
      effectiveConfigurations.push({
        model: model.value,
        effort,
        evidenceRef: evidence.value,
      });
    }
    normalized.effectiveConfigurations = effectiveConfigurations;
    if (!normalized.configurationEvidenceRef && effectiveConfigurations.length === 1) {
      normalized.configurationEvidenceRef = effectiveConfigurations[0].evidenceRef;
    }
  }
  if (
    normalized.supportsEffort === true
    && !normalized.efforts
    && !normalized.modelEfforts
  ) {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'capability.efforts or capability.modelEfforts is required when supportsEffort is true',
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  if (normalized.supportsEffort !== true && normalized.efforts) {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'capability.efforts must be absent unless supportsEffort is true',
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  if (normalized.supportsEffort !== true && normalized.defaultEffort) {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'capability.defaultEffort must be absent unless supportsEffort is true',
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  if (
    normalized.defaultModel
    && !(normalized.models || []).includes(normalized.defaultModel)
  ) {
    const error = failure(
      COLLAB_ERROR_CODES.INVALID_REQUEST,
      'capability.defaultModel must appear in the measured model catalog',
    );
    return { ok: false, receipt: rejectedReceipt(null, error) };
  }
  if (normalized.defaultEffort) {
    const efforts =
      normalized.modelEfforts?.[normalized.defaultModel]
      || normalized.efforts
      || [];
    if (!normalized.defaultModel || !efforts.includes(normalized.defaultEffort)) {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'capability.defaultEffort must be supported by capability.defaultModel',
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
  }
  for (const [index, configuration] of (normalized.effectiveConfigurations || []).entries()) {
    if (!(normalized.models || []).includes(configuration.model)) {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        `capability.effectiveConfigurations[${index}].model is not in the measured catalog`,
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
    if (configuration.effort) {
      const efforts =
        normalized.modelEfforts?.[configuration.model]
        || normalized.efforts
        || [];
      if (normalized.supportsEffort !== true || !efforts.includes(configuration.effort)) {
        const error = failure(
          COLLAB_ERROR_CODES.INVALID_REQUEST,
          `capability.effectiveConfigurations[${index}].effort is not supported by its model`,
        );
        return { ok: false, receipt: rejectedReceipt(null, error) };
      }
    }
  }
  if (normalized.verified === true && normalized.modelEfforts) {
    if (!normalized.catalogEvidenceRef) {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'verified capability.modelEfforts requires capability.catalogEvidenceRef',
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
    if (!normalized.defaultModel) {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'verified capability.modelEfforts requires capability.defaultModel',
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
    if (!normalized.effectiveConfigurations?.length) {
      const error = failure(
        COLLAB_ERROR_CODES.INVALID_REQUEST,
        'verified capability.modelEfforts requires capability.effectiveConfigurations',
      );
      return { ok: false, receipt: rejectedReceipt(null, error) };
    }
  }
  return { ok: true, capability: normalized };
};

const toToolResult = (receipt) =>
  toolText(JSON.stringify(receipt, null, 2), receipt.status === COLLAB_STATUSES.REJECTED || receipt.code !== null);

export const relayCollab = async (args) => {
  const normalized = normalizeCollabRequest(args);
  if (!normalized.ok) return toToolResult(normalized.receipt);
  const brokerToken = process.env.RELAY_COLLAB_BROKER_TOKEN || '';
  if (!/^[a-f0-9]{64}$/.test(brokerToken)) {
    return toToolResult(
      makeCollabReceipt({
        action: normalized.action,
        status: COLLAB_STATUSES.UNAVAILABLE,
        code: COLLAB_ERROR_CODES.COORDINATOR_UNAVAILABLE,
        message: 'protected broker connection is unavailable; relay_collab is not attached',
        requestId: normalized.requestId,
      }),
    );
  }
  try {
    const { invokeCoordinator } = await import('./coordinator.mjs');
    const response = await invokeCoordinator(
      normalized.request.root || process.cwd(),
      {
        request: normalized.request,
        brokerToken,
      },
    );
    if (response?.receipt) return toToolResult(response.receipt);
    return toToolResult(
      makeCollabReceipt({
        action: normalized.action,
        status: response?.code === COLLAB_ERROR_CODES.UNAUTHORIZED
          ? COLLAB_STATUSES.REJECTED
          : COLLAB_STATUSES.UNAVAILABLE,
        code: response?.code || COLLAB_ERROR_CODES.COORDINATOR_UNAVAILABLE,
        message: response?.message || 'local collaboration coordinator is unavailable',
        requestId: normalized.requestId,
        details: {
          retryable: response?.code === COLLAB_ERROR_CODES.COORDINATOR_UNAVAILABLE,
        },
      }),
    );
  } catch (error) {
    return toToolResult(
      makeCollabReceipt({
        action: normalized.action,
        status: COLLAB_STATUSES.UNAVAILABLE,
        code: COLLAB_ERROR_CODES.COORDINATOR_UNAVAILABLE,
        message: error?.message || String(error),
        requestId: normalized.requestId,
        details: {
          retryable: true,
        },
      }),
    );
  }
};
