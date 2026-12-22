import { realpath } from 'node:fs/promises';
import {
  collabConstraintsDigest,
  collabWriteScopeAllows,
  normalizeCollabWriteScope,
} from './contract.mjs';
import {
  createCollabExecutionFenceObservation,
  isTrustedCollabExecutionFence,
  validateCollabExecutionFenceHandle,
} from './execution-fence.mjs';
import {
  adapterOwnDataValue,
  adapterOwnOperation,
} from './adapter-facade.mjs';
import {
  collabEffectiveWriteScope,
  collabProviderEvidenceDigest,
  createApprovalStore,
  executionPolicyForProfile,
  validateExecutionAction,
} from './permissions.mjs';
import {
  completeRecoveryAcknowledgement,
  recoveryAcknowledgementMatches,
  recoveryCursor,
} from './adapters/recovery-window.mjs';
import { registeredCollabAdapterAuthority } from './adapter-authority.mjs';

const clone = (value) => structuredClone(value);

const expectedAdapterAuthority = (value) => {
  const kind = adapterOwnDataValue(value, 'kind');
  const adapterId = adapterOwnDataValue(value, 'adapterId');
  const operations = adapterOwnDataValue(value, 'operations');
  if (
    typeof kind !== 'string'
    || kind === ''
    || typeof adapterId !== 'string'
    || adapterId === ''
    || !Array.isArray(operations)
    || operations.length === 0
    || operations.some((operation) => typeof operation !== 'string' || operation === '')
  ) {
    return null;
  }
  return Object.freeze({
    kind,
    adapterId,
    operations: Object.freeze([...new Set(operations)]),
  });
};

const sameOperationSet = (left, right) => {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === rightSet.size
    && [...leftSet].every((operation) => rightSet.has(operation));
};

const authorityMatches = (actual, expected) => (
  actual
  && expected
  && actual.kind === expected.kind
  && actual.adapterId === expected.adapterId
  && sameOperationSet(actual.operations, expected.operations)
);

const CLEANUP_REF_VERSION = 2;
const CLEANUP_HANDLE_SOURCE_EXPLICIT = 'explicit';

const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

const livePermissionKey = (runId, officialRequestId, sessionKey = null) => (
  sessionKey
    ? `${runId}\0${sessionKey}\0${officialRequestId}`
    : `${runId}\0${officialRequestId}`
);

const receiptLike = (value) => (
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && own(value, 'ok')
);

const normalizedFailure = (receipt, operation, fallbackCode = 'adapter_error') => ({
  kind: 'failure',
  ok: false,
  status: receipt?.status || 'error',
  code: receipt?.code || fallbackCode,
  message: receipt?.message || `${operation} failed`,
  details: sanitize(receipt?.details ?? null),
  callRef: receipt?.callRef || receipt?.turn?.callRef || null,
  turn: sanitize(receipt?.turn ?? null),
  events: Array.isArray(receipt?.events) ? sanitize(receipt.events) : [],
  audit: sanitize(receipt?.audit ?? null),
  evidence: {
    receipt: sanitize(receipt || null),
    turn: sanitize(receipt?.turn || null),
    events: sanitize(receipt?.events || []),
    audit: sanitize(receipt?.audit || null),
  },
  sideEffect:
    receipt?.sideEffect
    || (receipt?.status === 'effect_unknown' ? 'unknown' : 'none'),
});

const explicitReplyEnvelope = (value) => (
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && (own(value, 'outcome') || own(value, 'body') || own(value, 'waitingOn'))
);

const parseJsonReply = (value) => {
  try {
    return { ok: true, value: JSON.parse(value) };
  } catch {
    return { ok: false, value: null };
  }
};

// A wrapper can terminate successfully while its MCP call failed. Inspect the
// returned envelope only, never search free text or nested business records.
const toolFailed = value => value?.isError === true || (value?.jsonrpc === '2.0'
  && (value.error != null || value.result?.isError === true));

const parseStructuredResult = (value, options) => {
  const payload = decodeStructuredResult(value, options);
  if (toolFailed(value) || toolFailed(payload) || toolFailed(payload?.body)) {
    return { outcome: 'fail', code: 'mcp_tool_error', message: 'MCP tool returned an error' };
  }
  return payload;
};

const decodeStructuredResult = (value, { adapterId = null } = {}) => {
  if (value == null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (explicitReplyEnvelope(value)) return clone(value);
    if (
      adapterId === 'claude-code-permission-host'
      && own(value, 'summary')
    ) {
      const summary = parseStructuredResult(value.summary);
      const envelope = explicitReplyEnvelope(summary)
        ? summary
        : { body: summary?.body ?? summary ?? null };
      if (Array.isArray(value.permissionDenials)) {
        envelope.permissionDenials = clone(value.permissionDenials);
      }
      return envelope;
    }
    if (typeof value.text === 'string') {
      const parsed = parseJsonReply(value.text);
      if (parsed.ok) {
        return explicitReplyEnvelope(parsed.value)
          ? clone(parsed.value)
          : { body: clone(parsed.value) };
      }
      return { body: clone(value) };
    }
    return { body: clone(value) };
  }
  if (typeof value === 'string') {
    const parsed = parseJsonReply(value);
    if (parsed.ok) {
      return explicitReplyEnvelope(parsed.value)
        ? clone(parsed.value)
        : { body: clone(parsed.value) };
    }
    return { body: { text: value } };
  }
  return { body: value };
};

const sanitize = (value) => {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(sanitize);
  if (typeof value !== 'object') {
    return typeof value === 'function' ? undefined : value;
  }
  if (typeof value.toRecord === 'function') return sanitize(value.toRecord());
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'function') continue;
    const normalized = sanitize(item);
    if (normalized !== undefined) result[key] = normalized;
  }
  return result;
};

const success = (status, details = {}) => ({
  kind: 'success',
  ok: true,
  status,
  ...details,
});

const failure = (status, code, message, details = null) => ({
  kind: 'failure',
  ok: false,
  status,
  code,
  message,
  details,
});

const withTimeout = async (promise, timeoutMs, {
  code = 'operation_timeout',
  message = 'operation timed out',
} = {}) => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(message), { code }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const hasEvidenceValue = (value) => {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value && typeof value === 'object' && Object.keys(value).length > 0);
};

const nonEmptyString = (value) => (
  typeof value === 'string' && value.trim() !== ''
);

const trustedNodeProjection = (node) => {
  const scope = normalizeCollabWriteScope(
    node?.writeScope,
    'trustedNode.writeScope',
  );
  if (
    !node
    || typeof node !== 'object'
    || !nonEmptyString(node.nodeId)
    || !nonEmptyString(node.participantId)
    || !Number.isInteger(node.nodeRevision)
    || node.nodeRevision < 1
    || !Number.isInteger(node.grantVersion)
    || node.grantVersion < 1
    || !scope.ok
  ) {
    return null;
  }
  return {
    nodeId: node.nodeId,
    participantId: node.participantId,
    nodeRevision: node.nodeRevision,
    grantVersion: node.grantVersion,
    writeScope: scope.value,
  };
};

const receiptCode = (receipt) => {
  for (const code of [receipt?.code, receipt?.result?.code]) {
    if (nonEmptyString(code)) return code.trim();
  }
  return null;
};

const CLEANUP_CAPABILITY_FIELDS = Object.freeze([
  'adapterId',
  'version',
  'evidenceRef',
  'configurationEvidenceRef',
  'transport',
  'model',
  'effort',
  'configurationDigest',
]);

const CLEANUP_CONFIGURATION_FIELDS = Object.freeze([
  'model',
  'effort',
  'modelSource',
  'effortSource',
  'evidenceRef',
  'configurationEvidenceRef',
]);

const CLEANUP_EXECUTION_FENCE_BINDING_FIELDS = Object.freeze([
  'digest',
  'writeScopeDigest',
  'backend',
  'workspaceRoot',
  'userId',
  'grantVersion',
]);

const cleanupResumeRecord = (value, fields) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = {};
  for (const field of fields) {
    if (!own(value, field)) continue;
    const normalized = sanitize(value[field]);
    if (normalized !== undefined) record[field] = normalized;
  }
  return record;
};

const sessionRecoveryRequired = (message, evidence = null) => ({
  kind: 'failure',
  ok: false,
  status: 'recovery_required',
  code: 'session_recovery_required',
  message,
  retryable: false,
  recoveryRequired: true,
  evidence: sanitize(evidence),
});

const callRefOf = (value) => (
  (nonEmptyString(value?.callRef) && value.callRef)
  || (nonEmptyString(value?.turn?.callRef) && value.turn.callRef)
  || (nonEmptyString(value?.evidence?.turn?.callRef) && value.evidence.turn.callRef)
  || null
);

const evidenceTurnIdOf = (value) => (
  value?.evidence?.turnId
  ?? value?.evidence?.turn?.turnId
  ?? value?.turn?.turnId
  ?? null
);

const terminalStatusOf = (value) => (
  value?.evidence?.terminalStatus
  ?? value?.turn?.evidence?.terminalStatus
  ?? value?.details?.terminalStatus
  ?? null
);

const terminalStatus = (value) => (
  typeof value === 'string'
  && [
    'completed',
    'cancelled',
    'failed',
    'terminated',
    'exited',
    'error',
    'interrupted',
    'end_turn',
    'refusal',
  ].includes(value.toLowerCase())
);

const terminationEvidenceOf = (receipt) => {
  const processDone = receipt?.turn?.processDone;
  return (
    receipt?.termination
    || receipt?.turn?.processEvidence
    || receipt?.processEvidence
    || receipt?.turn?.continuationTermination
    || receipt?.turn?.termination
    || (
      processDone
      && typeof processDone.then !== 'function'
      && processDone
    )
    || null
  );
};

const permissionResultBindingMismatch = (result, { turnId, adapterId }) => {
  if (!result || typeof result !== 'object') return null;
  const resultTurnIds = [result.turnId, result.turn_id];
  if (resultTurnIds.some((value) => (
    value !== undefined
    && value !== null
    && value !== turnId
  ))) {
    return 'turn';
  }
  const resultAdapterIds = [result.adapterId, result.adapter_id];
  if (resultAdapterIds.some((value) => (
    value !== undefined
    && value !== null
    && value !== adapterId
  ))) {
    return 'adapter';
  }
  return null;
};

const permissionResultContent = (value) => (
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && !explicitReplyEnvelope(value)
  && own(value, 'result')
    ? value.result
    : value
);

const normalizePermissionResult = (value, { turnId, adapterId }) => {
  const payload = parseStructuredResult(permissionResultContent(value), {
    adapterId,
  });
  return {
    payload,
    bindingMismatch: (
      permissionResultBindingMismatch(value, { turnId, adapterId })
      || permissionResultBindingMismatch(payload, { turnId, adapterId })
    ),
  };
};

const earliestTerminationAfterAcknowledgement = (
  events,
  acknowledgement,
  {
    acknowledgementMatches,
    postCursorStartIndex = -1,
    allowUnanchoredPostCursor = false,
  } = {},
) => {
  const acknowledgementSeq = acknowledgement?.seq;
  const acknowledgementIndex = events.findIndex((event) => (
    event === acknowledgement
    || (
      Number.isSafeInteger(acknowledgementSeq)
      && event?.seq === acknowledgementSeq
      && (
        event?.type === 'authorization_ack'
        || event?.type === 'authorization.ack'
      )
      && (
        typeof acknowledgementMatches !== 'function'
        || acknowledgementMatches(event)
      )
    )
  ));
  const localAcknowledgementIndex = (
    typeof acknowledgementMatches === 'function'
      ? events.findIndex(acknowledgementMatches)
      : -1
  );
  let earliest = null;
  let orderingUnproven = false;
  events.forEach((event, index) => {
    if (event?.type !== 'termination') return;
    let followsAcknowledgement = false;
    if (
      Number.isSafeInteger(acknowledgementSeq)
      && Number.isSafeInteger(event.seq)
    ) {
      followsAcknowledgement = event.seq > acknowledgementSeq;
    } else if (acknowledgementIndex >= 0) {
      followsAcknowledgement = index > acknowledgementIndex;
    } else if (localAcknowledgementIndex >= 0) {
      if (index > localAcknowledgementIndex) {
        followsAcknowledgement = true;
      } else {
        orderingUnproven = true;
      }
    } else if (index > postCursorStartIndex) {
      if (allowUnanchoredPostCursor) {
        followsAcknowledgement = true;
      } else {
        orderingUnproven = true;
      }
    }
    if (!followsAcknowledgement) return;
    if (!earliest) {
      earliest = { event, index };
      return;
    }
    if (
      Number.isSafeInteger(event.seq)
      && Number.isSafeInteger(earliest.event.seq)
      && event.seq < earliest.event.seq
    ) {
      earliest = { event, index };
    }
  });
  return {
    boundary: earliest,
    orderingUnproven,
  };
};

const earliestTerminationBoundary = (window, persisted) => {
  if (!window) return { boundary: persisted, orderingUnproven: false };
  if (!persisted) return { boundary: window, orderingUnproven: false };
  if (
    window.event === persisted.event
    || (
      Number.isSafeInteger(window.event.seq)
      && Number.isSafeInteger(persisted.event.seq)
    )
  ) {
    return {
      boundary: (
        Number.isSafeInteger(window.event.seq)
        && Number.isSafeInteger(persisted.event.seq)
        && persisted.event.seq < window.event.seq
      ) ? persisted : window,
      orderingUnproven: false,
    };
  }
  return {
    boundary: null,
    orderingUnproven: true,
  };
};

const permissionResultOrdering = ({
  resultEntry,
  resultIndex,
  terminationBoundary,
  source,
  windowTermination,
  persistedTermination,
  persistedEvents,
}) => {
  if (!resultEntry || !terminationBoundary) return { unproven: false, late: false };
  if (
    Number.isSafeInteger(resultEntry.seq)
    && Number.isSafeInteger(terminationBoundary.event.seq)
  ) {
    return {
      unproven: false,
      late: resultEntry.seq > terminationBoundary.event.seq,
    };
  }
  if (
    source === 'window'
    && terminationBoundary === windowTermination
  ) {
    return {
      unproven: false,
      late: resultIndex > terminationBoundary.index,
    };
  }
  if (
    source === 'persisted'
    && terminationBoundary === persistedTermination
  ) {
    const persistedResultIndex = persistedEvents.findIndex((event) => (
      event === resultEntry
      || (
        event?.type === 'result'
        && Number.isSafeInteger(event.seq)
        && event.seq === resultEntry.seq
      )
    ));
    if (persistedResultIndex >= 0) {
      return {
        unproven: false,
        late: persistedResultIndex > terminationBoundary.index,
      };
    }
  }
  return { unproven: true, late: false };
};

const permissionContinuationEvidence = (receipt, {
  turnId,
  adapterId,
  decision,
}) => {
  if (
    receipt?.turn?.turnId !== undefined
    && receipt.turn.turnId !== turnId
  ) {
    return failure('stale_turn', 'stale_turn', 'permission continuation belongs to another turn');
  }
  if (
    receipt?.turn?.adapterId !== undefined
    && receipt.turn.adapterId !== adapterId
  ) {
    return failure('stale_turn', 'stale_turn', 'permission continuation belongs to another adapter');
  }
  const events = Array.isArray(receipt?.events) ? receipt.events : [];
  const foreign = events.find((event) => (
    event?.turnId !== undefined && event.turnId !== turnId
  ));
  if (foreign) {
    return failure('stale_turn', 'stale_turn', 'permission continuation evidence belongs to another turn');
  }
  const resultEntries = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event?.type === 'result');
  const terminationEntries = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event?.type === 'termination');
  const resultEntry = resultEntries.at(-1) || null;
  const terminationEntry = terminationEntries.at(-1) || null;
  const termination = terminationEvidenceOf(receipt)
    || terminationEntry?.event?.data
    || null;
  if (!hasEvidenceValue(termination)) {
    return failure(
      'effect_unknown',
      'effect_unknown',
      'permission continuation has no current-turn termination evidence',
    );
  }
  const result = receipt?.result
    ?? receipt?.turn?.result
    ?? resultEntry?.event?.data
    ?? null;
  const {
    payload,
    bindingMismatch,
  } = normalizePermissionResult(result, {
    turnId,
    adapterId,
  });
  if (bindingMismatch === 'turn') {
    return failure('stale_turn', 'stale_turn', 'permission result payload belongs to another turn');
  }
  if (bindingMismatch === 'adapter') {
    return failure('stale_turn', 'stale_turn', 'permission result payload belongs to another adapter');
  }
  if (decision === 'allow') {
    if (!payload) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'permission continuation has no current-turn result',
      );
    }
    if (
      resultEntry
      && terminationEntry
      && resultEntry.index > terminationEntry.index
    ) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'permission result was observed after turn termination',
      );
    }
  }
  return success('continued', {
    result: payload,
    termination,
    permissionDenials: Array.isArray(receipt?.permissionDenials)
      ? clone(receipt.permissionDenials)
      : [],
  });
};

const permissionBindingMatches = (value, expected) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [key, aliases] of Object.entries({
    runId: ['runId', 'run_id'],
    nodeId: ['nodeId', 'node_id'],
    turnId: ['turnId', 'turn_id'],
    participantId: ['participantId', 'participant_id'],
    adapterId: ['adapterId', 'adapter_id'],
  })) {
    const present = aliases.find((alias) => own(value, alias));
    if (present && value[present] !== expected[key]) return false;
  }
  return true;
};

const permissionEventIdentity = (event, approval) => {
  const data = event?.data && typeof event.data === 'object'
    ? event.data
    : event;
  const actionDigest = data?.action
    ? collabConstraintsDigest(data.action)
    : data?.actionDigest;
  const providerEvidence = collabProviderEvidenceDigest({
    ...(data?.providerAction !== undefined
      ? { providerAction: data.providerAction }
      : {}),
    ...(data?.providerActionDigest !== undefined
      ? { providerActionDigest: data.providerActionDigest }
      : {}),
  });
  return {
    seq: event?.seq ?? null,
    officialRequestId: data?.officialRequestId ?? null,
    actionDigest: actionDigest ?? null,
    providerActionDigest: providerEvidence?.digest ?? null,
    turnId: event?.turnId ?? data?.turnId ?? null,
    nodeId: event?.nodeId ?? data?.nodeId ?? approval?.nodeId ?? null,
    participantId:
      event?.participantId
      ?? data?.participantId
      ?? approval?.participantId
      ?? null,
    adapterId:
      event?.adapterId
      ?? data?.adapterId
      ?? approval?.adapterId
      ?? null,
  };
};

const permissionEventMatchesApproval = (event, approval) => {
  if (
    event?.type !== 'permission_request'
    || !Number.isSafeInteger(event.seq)
    || event.seq !== approval?.providerEventSeq
  ) {
    return false;
  }
  const expected = approval?.providerEventIdentity || {
    seq: approval?.providerEventSeq ?? null,
    officialRequestId: approval?.officialRequestId ?? null,
    actionDigest: approval?.actionDigest ?? null,
    providerActionDigest: approval?.providerActionDigest ?? null,
    turnId: approval?.turnId ?? null,
    nodeId: approval?.nodeId ?? null,
    participantId: approval?.participantId ?? null,
    adapterId: approval?.adapterId ?? null,
  };
  const actual = permissionEventIdentity(event, approval);
  if (event?.permissionIdentity && typeof event.permissionIdentity === 'object') {
    Object.assign(actual, clone(event.permissionIdentity));
  }
  return [
    'seq',
    'officialRequestId',
    'actionDigest',
    'providerActionDigest',
    'turnId',
    'nodeId',
    'participantId',
    'adapterId',
  ].every((key) => (
    !Object.hasOwn(expected, key)
    || expected[key] === null
    || expected[key] === actual[key]
  ));
};

const nextPermissionRequestsFromEvidence = (receipt, expected) => {
  const listed = Array.isArray(receipt?.permissionRequests)
    ? receipt.permissionRequests
    : [];
  const events = (Array.isArray(receipt?.events) ? receipt.events : [])
    .filter((event) => event?.type === 'permission_request');
  if (listed.length === 0) {
    return failure(
      'effect_unknown',
      'effect_unknown',
      'next permission requests require same-turn event evidence',
    );
  }
  if (
    receipt?.turn?.turnId !== undefined
    && receipt.turn.turnId !== expected.turnId
  ) {
    return failure(
      'effect_unknown',
      'effect_unknown',
      'permission continuation turn belongs to another turn',
    );
  }

  const requests = [];
  const seenIds = new Set();
  for (const rawRequest of listed) {
    const request = rawRequest?.officialRequestId ? rawRequest : rawRequest?.data;
    const officialRequestId = request?.officialRequestId;
    if (
      !officialRequestId
      || !request.action
      || seenIds.has(officialRequestId)
    ) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'next permission request must have a fresh unique ID and normalized action',
      );
    }
    const matches = events.filter(
      (event) => event.data?.officialRequestId === officialRequestId,
    );
    if (matches.length !== 1) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'next permission request must have unique same-turn event evidence',
      );
    }
    const event = matches[0];
    if (
      event.turnId !== expected.turnId
      || !permissionBindingMatches(event, expected)
      || !permissionBindingMatches(event.data, expected)
      || !permissionBindingMatches(request, expected)
      || event.data?.action?.kind === undefined
      || collabConstraintsDigest(event.data) !== collabConstraintsDigest(request)
      || collabConstraintsDigest(event.data.action)
        !== collabConstraintsDigest(request.action)
    ) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'permission continuation evidence is not bound to the current turn',
      );
    }
    seenIds.add(officialRequestId);
    requests.push({ event, request });
  }
  return success('validated', { requests });
};

export class CollabRuntime {
  constructor({
    controlRoot = null,
    worktreeManager = null,
    startGrants = new Map(),
    approvalStoreFactory = createApprovalStore,
    now = () => Date.now(),
  } = {}) {
    this.controlRoot = controlRoot;
    this.worktreeManager = worktreeManager;
    this.startGrants = startGrants instanceof Map
      ? startGrants
      : new Map(Object.entries(startGrants || {}));
    this.approvalStoreFactory = approvalStoreFactory;
    this.approvalStores = new Map();
    this.pendingPermissions = new Map();
    this.approvalBindings = new Map();
    this.startTurnLocks = new Map();
    this.closeSessionLocks = new Map();
    this.liveSessions = new Map();
    this.liveSessionFenceBindings = new Map();
    this.cleanupResumeGenerations = new Map();
    this.liveTurns = new Map();
    this.sessionIdentities = new WeakMap();
    this.liveSessionAuthorities = new WeakMap();
    this.nextSessionIdentity = 0;
    this.factoryFenceIdentities = new WeakMap();
    this.trustedStates = new Map();
    this.now = now;
  }

  captureTrustedState(state) {
    if (!state?.run?.runId) {
      return failure('invalid_request', 'invalid_request', 'run state is required');
    }
    const runId = state.run.runId;
    const invalidateTrustedState = () => {
      this.trustedStates.delete(runId);
      this.startGrants.delete(runId);
      for (const key of this.approvalStores.keys()) {
        if (key.startsWith(`${runId}\0`)) this.approvalStores.delete(key);
      }
    };
    const projectedNodes = Array.isArray(state.run.nodes)
      ? state.run.nodes.map(trustedNodeProjection)
      : [];
    if (projectedNodes.some((node) => node === null)) {
      invalidateTrustedState();
      return failure(
        'runtime_state_corrupt',
        'runtime_state_corrupt',
        'trusted run contains an invalid node authorization',
      );
    }
    const managedNode = state.run.managedInitiator?.node;
    if (managedNode) {
      const projectedManagedNode = trustedNodeProjection(managedNode);
      const managedParticipantId = state.run.managedInitiator?.participant?.participantId;
      if (
        !projectedManagedNode
        || projectedManagedNode.participantId !== managedParticipantId
      ) {
        invalidateTrustedState();
        return failure(
          'runtime_state_corrupt',
          'runtime_state_corrupt',
          'managed initiator node authorization is invalid',
        );
      }
      const existing = projectedNodes.findIndex(
        (node) => node.nodeId === projectedManagedNode.nodeId,
      );
      if (existing >= 0) projectedNodes[existing] = projectedManagedNode;
      else projectedNodes.push(projectedManagedNode);
    }
    if (state.startGrant) {
      this.startGrants.set(runId, sanitize(state.startGrant));
    } else {
      this.startGrants.delete(runId);
    }
    this.trustedStates.set(runId, {
      userId: state.userId || state.startGrant?.userId || null,
      startGrant: state.startGrant ? sanitize(state.startGrant) : null,
      nodes: (
        Array.isArray(state.run.nodes)
        || projectedNodes.length > 0
      ) ? projectedNodes : null,
    });
    return success('captured', { runId });
  }

  registerStartGrant(runId, startGrant) {
    if (typeof runId !== 'string' || !runId) {
      return failure('invalid_request', 'invalid_request', 'runId is required');
    }
    if (!startGrant || typeof startGrant !== 'object') {
      return failure('unauthorized', 'unauthorized', 'startGrant is required');
    }
    this.startGrants.set(runId, clone(startGrant));
    return success('registered', { runId });
  }

  startGrantFor(runId) {
    const grant = this.startGrants.get(runId);
    return grant ? clone(grant) : null;
  }

  #adapterAuthority(adapter) {
    const authority = expectedAdapterAuthority(
      registeredCollabAdapterAuthority(adapter),
    );
    const adapterId = adapterOwnDataValue(adapter, 'adapterId');
    return authority
      && typeof adapterId === 'string'
      && authority.adapterId === adapterId
      ? authority
      : null;
  }

  trustedStateFor(runId) {
    const state = this.trustedStates.get(runId);
    return state ? clone(state) : null;
  }

  approvalStoreKey(runId, adapterId) {
    return `${runId}\0${adapterId}`;
  }

  async ensureApprovalStore({ run, adapterId }) {
    if (!run?.runId || !adapterId) {
      return failure('invalid_request', 'invalid_request', 'run and adapterId are required');
    }
    const key = this.approvalStoreKey(run.runId, adapterId);
    const existing = this.approvalStores.get(key);
    if (existing) return success('ready', { store: existing.store });
    const trusted = this.trustedStateFor(run.runId);
    const startGrant = trusted?.startGrant || this.startGrantFor(run.runId);
    if (
      !startGrant
      || !trusted?.userId
      || startGrant.userId !== trusted.userId
      || startGrant.controlRoot !== run.controlRoot
    ) {
      return failure(
        'permission_binding_unavailable',
        'permission_binding_unavailable',
        'durable trusted startGrant/userId are required for permission handling',
      );
    }
    const created = await this.approvalStoreFactory({
      adapterId,
      startGrant: clone(startGrant),
      mode: run.mode,
      task: run.task ?? undefined,
      now: this.now,
    });
    if (!created?.ok || !created.store) {
      return normalizedFailure(created, 'createApprovalStore', 'permission_binding_unavailable');
    }
    const persisted = [
      ...Object.values(run.pendingApprovals || {}),
      ...Object.values(run.approvals || {}),
    ];
    if (typeof created.store.restoreApprovals === 'function') {
      created.store.restoreApprovals(persisted);
    }
    this.approvalStores.set(key, {
      adapterId,
      runId: run.runId,
      store: created.store,
    });
    return success('ready', { store: created.store });
  }

  async prepareWorkspace({ run, node, participant, turn, acceptedArtifacts } = {}) {
    const artifactsWereProvided = acceptedArtifacts !== undefined;
    const requestedArtifacts = artifactsWereProvided ? acceptedArtifacts : [];
    if (
      (artifactsWereProvided && !Array.isArray(requestedArtifacts))
      || (requestedArtifacts.length > 0 && run.mode !== 'worktree')
    ) {
      return failure('invalid_request', 'invalid_request', 'acceptedArtifacts requires worktree mode and a list');
    }
    if (!this.worktreeManager) {
      if (requestedArtifacts.length > 0) {
        return failure('paused', 'workspace_unavailable', 'accepted artifacts require a managed writer workspace');
      }
      return success('unmanaged', {
        workspace: null,
        executionFence: null,
      });
    }
    if (run.mode === 'worktree' && artifactsWereProvided) {
      const dependencies = turn.inputSnapshot?.dependencyVersions;
      if (!Array.isArray(dependencies)) {
        return failure('paused', 'artifact_input_mismatch', 'dependency versions are unavailable for accepted artifacts');
      }
      const matchesDependency = (artifact, dependency) =>
        artifact?.nodeId === dependency.nodeId
        && artifact?.nodeRevision === dependency.nodeRevision
        && artifact?.resultId === dependency.resultId;
      const artifactDependencies = dependencies.filter(
        (dependency) => dependency?.artifact?.artifactId && dependency?.artifact?.digest,
      );
      if (
        requestedArtifacts.some(
          (artifact) => !artifactDependencies.some((dependency) => matchesDependency(artifact, dependency)),
        )
        || artifactDependencies.some((dependency) => !requestedArtifacts.some(
          (artifact) =>
            matchesDependency(artifact, dependency)
            && artifact.artifactId === dependency.artifact.artifactId
            && artifact.artifactDigest === dependency.artifact.digest,
        ))
      ) {
        return failure('paused', 'artifact_input_mismatch', 'accepted artifacts do not match the current turn dependencies');
      }
    }
    const trustedState = this.trustedStates.get(run.runId);
    const authorizedNodes = Array.isArray(trustedState?.nodes)
      ? trustedState.nodes
      : (Array.isArray(run.nodes) ? run.nodes : null);
    if (run.mode === 'result' && !authorizedNodes) {
      return failure(
        'paused',
        'workspace_authorization_unavailable',
        'result workspace requires a trusted run node authorization',
      );
    }
    const authorizedNode = authorizedNodes
      ? authorizedNodes.find((candidate) => candidate?.nodeId === node?.nodeId)
      : null;
    const nodeScope = normalizeCollabWriteScope(
      node?.writeScope ?? [],
      'node.writeScope',
    );
    const authorizedNodeScope = authorizedNode
      ? normalizeCollabWriteScope(
          authorizedNode.writeScope ?? [],
          'trustedNode.writeScope',
        )
      : null;
    if (!nodeScope.ok || (authorizedNode && !authorizedNodeScope?.ok)) {
      return normalizedFailure(
        !nodeScope.ok ? nodeScope : authorizedNodeScope,
        'prepareWorkspace',
        'invalid_request',
      );
    }
    if (run.mode === 'result' && authorizedNodes) {
      if (!authorizedNode) {
        return failure(
          'stale_turn',
          'stale_turn',
          'result workspace node is absent from the trusted run plan',
        );
      }
      if (
        node?.participantId !== authorizedNode.participantId
        || node?.nodeRevision !== authorizedNode.nodeRevision
        || (node?.grantVersion ?? run.grantVersion ?? 1)
          !== (authorizedNode.grantVersion ?? run.grantVersion ?? 1)
      ) {
        return failure(
          'stale_turn',
          'stale_turn',
          'result workspace node no longer matches the trusted run plan',
        );
      }
      if (
        collabConstraintsDigest(nodeScope.value)
        !== collabConstraintsDigest(authorizedNodeScope.value)
      ) {
        return failure(
          'paused',
          'write_scope_mismatch',
          'result workspace node scope differs from the trusted run plan',
        );
      }
    }
    const resultWriteScope = run.mode === 'result'
      ? [...authorizedNodeScope.value]
      : [...nodeScope.value];
    const startGrant = this.startGrantFor(run.runId);
    const common = {
      runId: run.runId,
      nodeId: node.nodeId,
      baseSha: run.baseSha,
      executionRoot: run.executionRoot || null,
      executionBranch: run.executionBranch || null,
      inputRefs: node.inputRefs || [],
      dependencies: node.dependsOn || [],
      environment: run.environment || {},
      adapterId: participant.adapterId,
      userId: startGrant?.userId || run.userId || null,
      grantVersion:
        authorizedNode?.grantVersion
        || node.grantVersion
        || run.grantVersion
        || 1,
    };
    const prepared = run.mode === 'worktree'
      ? await this.worktreeManager.createWriterWorktree({
          ...common,
          expectedBranch: run.branch || null,
          expectedHead: run.expectedHead || null,
          writeScope: nodeScope.value,
          gitInputs: run.gitInputs || [],
          acceptedArtifacts: requestedArtifacts,
        })
      : await this.worktreeManager.createResultWorkspace({
          ...common,
          writeScope: resultWriteScope,
          gitInputs: run.gitInputs || [],
        });
    if (!prepared?.ok) return normalizedFailure(prepared, 'prepareWorkspace', 'workspace_unavailable');
    const workspace = run.mode === 'worktree'
      ? prepared.worktree
      : prepared.workspace;
    if (
      !workspace
      || typeof workspace.path !== 'string'
      || !workspace.executionFence
      || typeof workspace.executionFence !== 'object'
    ) {
      return failure(
        'runtime_state_corrupt',
        'runtime_state_corrupt',
        'P5 workspace did not return a path and verified execution fence',
      );
    }
    const executionFence = workspace.executionFence;
    // Only the injected workspace manager reaches this branch. Persisted
    // sessions and adapter output are checked later as observations.
    const expectedWriteScope = run.mode === 'worktree'
      ? nodeScope.value
      : resultWriteScope;
    if (
      run.mode === 'result'
      && collabConstraintsDigest(workspace.writeScope || [])
        !== collabConstraintsDigest(expectedWriteScope || [])
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'result workspace scope does not match the trusted run node',
      );
    }
    const brandedFence = isTrustedCollabExecutionFence(executionFence);
    const fenceCheck = await validateCollabExecutionFenceHandle(
      executionFence,
      {
        workspaceRoot: workspace.path,
        writeScope: expectedWriteScope,
        userId: common.userId,
        grantVersion: common.grantVersion,
        factoryVerified: true,
        captureIdentity: !brandedFence,
      },
    );
    if (!fenceCheck.ok) return normalizedFailure(fenceCheck, 'prepareWorkspace');
    if (!brandedFence) {
      this.factoryFenceIdentities.set(executionFence, fenceCheck.filesystemIdentity);
    }
    const materialized = workspace.materializedInputs;
    if (requestedArtifacts.length > 0 && (!materialized?.root || !materialized.manifestPath)) {
      return failure('paused', 'workspace_unavailable', 'accepted artifact input manifest is unavailable');
    }
    return success('ready', {
      workspace,
      executionFence,
      reused: prepared.reused === true,
      turnId: turn.turnId,
      ...(requestedArtifacts.length > 0 ? {
        artifactInput: { root: materialized.root, manifestPath: materialized.manifestPath },
      } : {}),
    });
  }

  workspaceRecord(workspace) {
    if (!workspace) return null;
    const record = sanitize(workspace);
    delete record.executionFence;
    return record;
  }

  executionFenceRecord(executionFence) {
    return executionFence ? sanitize(executionFence) : null;
  }

  sessionRecord(session) {
    return session ? sanitize(session) : null;
  }

  liveSessionKey(runId, participantId) {
    return runId && participantId ? `${runId}\0${participantId}` : null;
  }

  liveSession(runId, participantId) {
    const key = this.liveSessionKey(runId, participantId);
    return key ? this.liveSessions.get(key) || null : null;
  }

  sessionCleanupRef(runId, participantId, session, binding = null) {
    if (!session || typeof session !== 'object') return null;
    const officialRef = nonEmptyString(session.officialRef) ? session.officialRef : null;
    const officialSessionId = nonEmptyString(session.officialSessionId)
      ? session.officialSessionId
      : null;
    const relaySessionId = nonEmptyString(session.relaySessionId)
      ? session.relaySessionId
      : null;
    const handle = nonEmptyString(session.handle) ? session.handle : null;
    const adapterId = nonEmptyString(binding?.adapterId)
      ? binding.adapterId
      : (nonEmptyString(session.adapterId) ? session.adapterId : null);
    const authoritativeParticipantId = nonEmptyString(binding?.participantId)
      ? binding.participantId
      : (
          nonEmptyString(session.participantId)
            ? session.participantId
            : participantId
        );
    return {
      refVersion: CLEANUP_REF_VERSION,
      liveKey: this.liveSessionKey(runId, participantId),
      runId: session.runId || binding?.runId || runId || null,
      nodeId: session.nodeId || binding?.nodeId || null,
      turnId: session.turnId || binding?.turnId || null,
      handle,
      handleSource: handle ? CLEANUP_HANDLE_SOURCE_EXPLICIT : null,
      adapterId,
      participantId: authoritativeParticipantId || null,
      officialRef,
      officialSessionId,
      relaySessionId,
      role: nonEmptyString(session.role) ? session.role : null,
      cwd: nonEmptyString(session.cwd) ? session.cwd : null,
      model: nonEmptyString(session.model) ? session.model : null,
      effort: nonEmptyString(session.effort) ? session.effort : null,
      permissionProfile: nonEmptyString(session.permissionProfile)
        ? session.permissionProfile
        : null,
      capabilityBinding: cleanupResumeRecord(
        session.capabilityBinding,
        CLEANUP_CAPABILITY_FIELDS,
      ),
      configurationSource: cleanupResumeRecord(
        session.configurationSource,
        CLEANUP_CONFIGURATION_FIELDS,
      ),
      executionFenceBinding: cleanupResumeRecord(
        session.executionFenceBinding,
        CLEANUP_EXECUTION_FENCE_BINDING_FIELDS,
      ),
      writeScope: Array.isArray(session.writeScope)
        ? session.writeScope.filter((item) => typeof item === 'string')
        : [],
      userId: nonEmptyString(session.userId) ? session.userId : null,
      grantVersion: Number.isInteger(session.grantVersion) ? session.grantVersion : null,
    };
  }

  invalidateCleanupResume(runId, participantId, generation) {
    const key = this.liveSessionKey(runId, participantId);
    if (!key || !nonEmptyString(generation)) return false;
    if (this.cleanupResumeGenerations.get(key) !== generation) return false;
    this.cleanupResumeGenerations.delete(key);
    return true;
  }

  #cleanupResumeIsCurrent(runId, participantId, generation) {
    if (!nonEmptyString(generation)) return true;
    const key = this.liveSessionKey(runId, participantId);
    return Boolean(key) && this.cleanupResumeGenerations.get(key) === generation;
  }

  #cleanupHandleIsSynthesized(cleanupRef) {
    const handle = nonEmptyString(cleanupRef?.handle) ? cleanupRef.handle : null;
    if (!handle) return false;
    if (cleanupRef?.refVersion === CLEANUP_REF_VERSION || cleanupRef?.handleSource) {
      return cleanupRef.handleSource === 'synthesized';
    }
    return [
      cleanupRef?.officialRef,
      cleanupRef?.officialSessionId,
      cleanupRef?.relaySessionId,
    ].some((identity) => nonEmptyString(identity) && identity === handle);
  }

  resolveCleanupSessionIdentity(cleanupRef, {
    adapter = null,
    participants = [],
    participantId = null,
    journalAdapterId = null,
    journalParticipantId = null,
  } = {}) {
    const actualAdapterIdCandidates = [
      ['adapter', adapter?.adapterId],
      ['adapterObject', adapter?.id],
    ].filter(([, value]) => nonEmptyString(value));
    if (actualAdapterIdCandidates.length === 0) {
      return sessionRecoveryRequired(
        'the selected cleanup adapter has no verifiable object identity',
        {
          causeCode: 'cleanup_adapter_object_identity_missing',
        },
      );
    }
    const durableParticipants = (Array.isArray(participants) ? participants : [])
      .map((entry) => ({
        source: entry?.source || 'participant',
        participant: entry?.participant || entry,
      }))
      .filter((entry) => entry.participant && typeof entry.participant === 'object');
    if (durableParticipants.length === 0) {
      return sessionRecoveryRequired(
        'the durable cleanup participant record is missing',
        {
          causeCode: 'cleanup_durable_participant_missing',
        },
      );
    }
    const durableAdapterIdCandidates = [];
    const durableParticipantIdCandidates = [];
    for (const entry of durableParticipants) {
      const durableParticipantId = nonEmptyString(entry.participant.participantId)
        ? entry.participant.participantId
        : null;
      const durableAdapterId = nonEmptyString(entry.participant.adapterId)
        ? entry.participant.adapterId
        : null;
      if (!durableParticipantId) {
        return sessionRecoveryRequired(
          'a durable cleanup participant has no participant identity',
          {
            causeCode: 'cleanup_participant_identity_missing',
            source: entry.source,
          },
        );
      }
      if (!durableAdapterId) {
        return sessionRecoveryRequired(
          'a durable cleanup participant has no adapter binding',
          {
            causeCode: 'cleanup_participant_adapter_binding_missing',
            source: entry.source,
          },
        );
      }
      durableParticipantIdCandidates.push([entry.source, durableParticipantId]);
      durableAdapterIdCandidates.push([entry.source, durableAdapterId]);
    }
    const adapterCandidates = [
      ['journalRecord', journalAdapterId],
      ['journalSession', cleanupRef?.adapterId],
      ...durableAdapterIdCandidates,
      ...actualAdapterIdCandidates,
    ].filter(([, value]) => nonEmptyString(value));
    const participantCandidates = [
      ['journalRecord', journalParticipantId],
      ['journalSession', cleanupRef?.participantId],
      ['context', participantId],
      ...durableParticipantIdCandidates,
    ].filter(([, value]) => nonEmptyString(value));
    const uniqueAdapterIds = [...new Set(adapterCandidates.map(([, value]) => value))];
    const uniqueParticipantIds = [
      ...new Set(participantCandidates.map(([, value]) => value)),
    ];
    if (uniqueAdapterIds.length === 0) {
      return sessionRecoveryRequired(
        'the cleanup adapter identity cannot be reconstructed',
        {
          causeCode: 'cleanup_adapter_identity_missing',
          sources: adapterCandidates,
        },
      );
    }
    if (uniqueAdapterIds.length > 1) {
      return sessionRecoveryRequired(
        'the cleanup adapter identity is not unique',
        {
          causeCode: 'cleanup_adapter_identity_mismatch',
          expected: uniqueAdapterIds[0],
          actual: uniqueAdapterIds[1],
          sources: adapterCandidates,
        },
      );
    }
    if (uniqueParticipantIds.length === 0) {
      return sessionRecoveryRequired(
        'the cleanup participant identity cannot be reconstructed',
        {
          causeCode: 'cleanup_participant_identity_missing',
          sources: participantCandidates,
        },
      );
    }
    if (uniqueParticipantIds.length > 1) {
      return sessionRecoveryRequired(
        'the cleanup participant identity is not unique',
        {
          causeCode: 'cleanup_participant_identity_mismatch',
          expected: uniqueParticipantIds[0],
          actual: uniqueParticipantIds[1],
          sources: participantCandidates,
        },
      );
    }
    const adapterId = uniqueAdapterIds[0];
    const resolvedParticipantId = uniqueParticipantIds[0];
    return success('resolved', {
      adapterId,
      participantId: resolvedParticipantId,
      ref: {
        ...clone(cleanupRef || {}),
        adapterId,
        participantId: resolvedParticipantId,
      },
    });
  }

  cleanupSessionIdentityMismatch(cleanupRef, session, {
    allowMissingAdapterId = false,
  } = {}) {
    const includeHandle = !this.#cleanupHandleIsSynthesized(cleanupRef);
    const fields = [
      'adapterId',
      'participantId',
      ...(includeHandle ? ['handle'] : []),
      'officialRef',
      'officialSessionId',
      'relaySessionId',
    ];
    for (const field of fields) {
      const expected = nonEmptyString(cleanupRef?.[field]) ? cleanupRef[field] : null;
      if (!expected) continue;
      const actual = nonEmptyString(session?.[field]) ? session[field] : null;
      if (field === 'adapterId' && actual == null && allowMissingAdapterId) continue;
      if (actual !== expected) {
        return { field, expected, actual };
      }
    }
    return null;
  }

  async resumeSessionForCleanup(adapter, cleanupRef, context = {}) {
    if (!cleanupRef || typeof cleanupRef !== 'object') {
      return sessionRecoveryRequired('the persisted cleanup session reference is missing');
    }
    const officialRef = nonEmptyString(cleanupRef.officialRef)
      ? cleanupRef.officialRef
      : null;
    const officialSessionId = nonEmptyString(cleanupRef.officialSessionId)
      ? cleanupRef.officialSessionId
      : null;
    const relaySessionId = nonEmptyString(cleanupRef.relaySessionId)
      ? cleanupRef.relaySessionId
      : null;
    const handle = nonEmptyString(cleanupRef.handle) ? cleanupRef.handle : null;
    if (!officialRef && !officialSessionId && !relaySessionId && !handle) {
      return sessionRecoveryRequired(
        'the persisted cleanup session has no adapter-resumable identity',
      );
    }
    const resolvedIdentity = this.resolveCleanupSessionIdentity(cleanupRef, {
      adapter,
      participants: context.durableParticipants || [],
      participantId: context.participantId || null,
      journalAdapterId: context.journalAdapterId || null,
      journalParticipantId: context.journalParticipantId || null,
    });
    if (!resolvedIdentity.ok) return resolvedIdentity;
    const authority = expectedAdapterAuthority(this.#adapterAuthority(adapter));
    const expectedAuthority = expectedAdapterAuthority(
      context.expectedAdapterAuthority,
    );
    if (
      !authority
      || !authority.operations.includes('resumeSession')
      || (expectedAuthority && !authorityMatches(authority, expectedAuthority))
      || (
        context.expectedAdapter !== undefined
        && context.expectedAdapter !== adapter
      )
    ) {
      return sessionRecoveryRequired(
        'the cleanup session requires the exact registered adapter authority',
        {
          causeCode: 'cleanup_adapter_authority_mismatch',
          adapterId: adapter?.adapterId || cleanupRef.adapterId || null,
        },
      );
    }
    const contextIdentityMismatch = [
      ['runId', context.runId, cleanupRef.runId],
      ['participantId', context.participantId, cleanupRef.participantId],
      ['nodeId', context.nodeId, cleanupRef.nodeId],
      ['turnId', context.turnId, cleanupRef.turnId],
      ['controlRoot', context.controlRoot, cleanupRef.controlRoot],
      ['fence', context.fence, cleanupRef.fence],
    ].find(([, actual, expected]) => (
      nonEmptyString(actual)
      && nonEmptyString(expected)
      && actual !== expected
    ));
    if (contextIdentityMismatch) {
      return sessionRecoveryRequired(
        `the cleanup context ${contextIdentityMismatch[0]} does not match the persisted session`,
        {
          causeCode: 'cleanup_context_identity_mismatch',
          field: contextIdentityMismatch[0],
          expected: contextIdentityMismatch[2],
          actual: contextIdentityMismatch[1],
        },
      );
    }
    const resumeSession = adapterOwnOperation(adapter, 'resumeSession');
    if (!resumeSession) {
      return sessionRecoveryRequired(
        'the persisted cleanup session adapter cannot resume provider state',
        { adapterId: adapter?.adapterId || cleanupRef.adapterId || null },
      );
    }
    let liveExecutionFence = null;
    let sessionExecutionFence = null;
    if (context.executionFence != null) {
      const candidate = context.executionFence;
      const candidateIsLive = (
        isTrustedCollabExecutionFence(candidate)
        || this.factoryFenceIdentities.has(candidate)
        || typeof candidate.wrapInvocation === 'function'
      );
      if (candidateIsLive) {
        if (context.expectedAdapter !== adapter) {
          return sessionRecoveryRequired(
            'live cleanup resume requires the exact adapter object',
            { causeCode: 'cleanup_adapter_identity_mismatch' },
          );
        }
        const liveBinding = this.liveSessionFenceBindings.get(
          this.liveSessionKey(context.runId, context.participantId),
        );
        if (
          liveBinding
          && (
            liveBinding.executionFence !== candidate
            || !authorityMatches(liveBinding.authority, authority)
          )
        ) {
          return sessionRecoveryRequired(
            'live cleanup resume does not match the existing live fence binding',
            {
              causeCode: 'cleanup_fence_binding_mismatch',
            },
          );
        }
        const factoryIdentity = this.factoryFenceIdentities.get(candidate);
        if (
          !factoryIdentity
          && !isTrustedCollabExecutionFence(candidate)
        ) {
          return sessionRecoveryRequired(
            'live cleanup resume requires a factory-issued execution fence',
            { causeCode: 'cleanup_fence_identity_missing' },
          );
        }
        const fenceCheck = await validateCollabExecutionFenceHandle(candidate, {
          workspaceRoot: context.cwd || candidate.workspaceRoot,
          writeScope: context.writeScope,
          userId: context.userId,
          grantVersion: context.grantVersion,
          factoryVerified: factoryIdentity !== undefined,
          trustedIdentity: factoryIdentity,
        });
        if (!fenceCheck.ok) {
          return sessionRecoveryRequired(
            'live cleanup resume requires the exact factory execution fence',
            {
              causeCode: 'cleanup_fence_identity_mismatch',
              fence: normalizedFailure(fenceCheck, 'resumeSession'),
            },
          );
        }
        liveExecutionFence = candidate;
        sessionExecutionFence = candidate;
      } else {
        sessionExecutionFence = sanitize(candidate);
      }
    }
    const session = {
      runId: cleanupRef.runId || context.runId || null,
      nodeId: cleanupRef.nodeId || context.nodeId || null,
      turnId: cleanupRef.turnId || context.turnId || null,
      adapterId: resolvedIdentity.adapterId,
      participantId: resolvedIdentity.participantId,
      handle,
      officialRef,
      officialSessionId,
      relaySessionId,
      role: context.role || cleanupRef.role || null,
      cwd: context.cwd || cleanupRef.cwd || null,
      model: context.model || cleanupRef.model || null,
      effort: context.effort || cleanupRef.effort || null,
      permissionProfile:
        cleanupRef.permissionProfile
        || context.permissionProfile
        || null,
      capabilityBinding: cleanupResumeRecord(
        cleanupRef.capabilityBinding || context.capabilityBinding,
        CLEANUP_CAPABILITY_FIELDS,
      ),
      configurationSource: cleanupResumeRecord(
        cleanupRef.configurationSource || context.configurationSource,
        CLEANUP_CONFIGURATION_FIELDS,
      ),
      executionFenceBinding: cleanupResumeRecord(
        cleanupRef.executionFenceBinding || context.executionFenceBinding,
        CLEANUP_EXECUTION_FENCE_BINDING_FIELDS,
      ) || (sessionExecutionFence ? {
        digest: collabConstraintsDigest(sessionExecutionFence),
        writeScopeDigest: collabConstraintsDigest(
          sessionExecutionFence.writeScope || [],
        ),
        backend: sessionExecutionFence.backend || null,
        workspaceRoot: sessionExecutionFence.workspaceRoot || null,
        userId: sessionExecutionFence.userId ?? context.userId ?? null,
        grantVersion:
          sessionExecutionFence.grantVersion
          ?? context.grantVersion
          ?? null,
      } : null),
      writeScope: Array.isArray(context.writeScope)
        ? [...context.writeScope]
        : [...(cleanupRef.writeScope || [])],
      userId: context.userId ?? cleanupRef.userId ?? null,
      grantVersion: context.grantVersion ?? cleanupRef.grantVersion ?? null,
      executionFence: sessionExecutionFence,
      closed: false,
    };
    const identityRef = resolvedIdentity.ref;
    const resumeGeneration = nonEmptyString(context.resumeGeneration)
      ? context.resumeGeneration
      : null;
    if (resumeGeneration) {
      this.cleanupResumeGenerations.set(
        this.liveSessionKey(context.runId, context.participantId),
        resumeGeneration,
      );
    }
    try {
      const resumed = await resumeSession.call(adapter, session, {
        runId: context.runId,
        nodeId: context.nodeId,
        turnId: context.turnId,
        participantId: context.participantId,
        role: context.role,
        cwd: context.cwd,
        model: context.model ?? undefined,
        effort: context.effort ?? undefined,
        capabilityBinding: session.capabilityBinding,
        permissionProfile: session.permissionProfile,
        executionFenceBinding: session.executionFenceBinding,
        writeScope: context.writeScope,
        userId: context.userId,
        grantVersion: context.grantVersion,
        executionFence: sessionExecutionFence,
        executionFenceObservation: context.executionFenceObservation,
      });
      const resumeCurrent = this.#cleanupResumeIsCurrent(
        context.runId,
        context.participantId,
        resumeGeneration,
      );
      const liveSession = receiptLike(resumed)
        ? (
            resumed.ok === true
            && resumed.status !== 'rebuild_required'
            && resumed.mode !== 'rebuild'
              ? resumed.session || null
              : null
          )
        : resumed;
      if (!liveSession || typeof liveSession !== 'object') {
        if (resumeGeneration && resumeCurrent) {
          this.invalidateCleanupResume(
            context.runId,
            context.participantId,
            resumeGeneration,
          );
        }
        return sessionRecoveryRequired(
          'the persisted cleanup session could not be rehydrated',
          {
            adapterId: adapter.adapterId || cleanupRef.adapterId || null,
            receipt: sanitize(resumed),
            ...(!resumeCurrent ? { resumeGeneration, late: true } : {}),
          },
        );
      }
      if (liveSession.closed === true) {
        if (resumeGeneration && resumeCurrent) {
          this.invalidateCleanupResume(
            context.runId,
            context.participantId,
            resumeGeneration,
          );
        }
        return sessionRecoveryRequired(
          'the persisted cleanup session is already closed before provider rehydration',
          !resumeCurrent
            ? { resumeGeneration, late: true, closeStatus: 'already_closed' }
            : null,
        );
      }
      const identityMismatch = this.cleanupSessionIdentityMismatch(
        identityRef,
        liveSession,
        { allowMissingAdapterId: true },
      );
      if (identityMismatch) {
        if (resumeGeneration && resumeCurrent) {
          this.invalidateCleanupResume(
            context.runId,
            context.participantId,
            resumeGeneration,
          );
        }
        return sessionRecoveryRequired(
          `the rehydrated cleanup session does not match persisted ${identityMismatch.field}`,
          {
            mismatchedField: identityMismatch.field,
            expected: identityMismatch.expected,
            actual: identityMismatch.actual,
            ...(!resumeCurrent ? {
              resumeGeneration,
              late: true,
              closeStatus: 'skipped_identity_mismatch',
            } : {}),
          },
        );
      }
      if (liveExecutionFence) {
        const observedExecutionFence = (
          liveSession.runtimeExecutionFence
          ?? liveSession.executionFence
        );
        if (observedExecutionFence !== liveExecutionFence) {
          if (resumeGeneration && resumeCurrent) {
            this.invalidateCleanupResume(
              context.runId,
              context.participantId,
              resumeGeneration,
            );
          }
          return sessionRecoveryRequired(
            'the rehydrated cleanup session does not preserve the live execution fence',
            {
              causeCode: 'cleanup_fence_identity_mismatch',
              ...(!resumeCurrent ? { resumeGeneration, late: true } : {}),
            },
          );
        }
      } else if (
        liveSession.executionFence
        && sessionExecutionFence
        && collabConstraintsDigest(liveSession.executionFence)
          !== collabConstraintsDigest(sessionExecutionFence)
      ) {
        if (resumeGeneration && resumeCurrent) {
          this.invalidateCleanupResume(
            context.runId,
            context.participantId,
            resumeGeneration,
          );
        }
        return sessionRecoveryRequired(
          'the rehydrated cleanup session changed its serialized execution fence binding',
          {
            causeCode: 'cleanup_fence_binding_mismatch',
            ...(!resumeCurrent ? { resumeGeneration, late: true } : {}),
          },
        );
      }
      if (!resumeCurrent) {
        const close = await this.#closeOrphanSession(adapter, liveSession, {
          runId: context.runId,
          participantId: context.participantId,
          timeoutMs: context.cleanupTimeoutMs,
        });
        return {
          ...sessionRecoveryRequired(
            'the cleanup resume completed after its attempt was fenced',
            {
              resumeGeneration,
              late: true,
              closeStatus: close?.ok === true
                ? (close.status || 'closed')
                : (close?.code || 'failed'),
            },
          ),
          lateResume: {
            session: sanitize(liveSession),
            attemptId: context.attemptId || null,
            fence: context.fence || null,
            resumeGeneration,
            close: sanitize(close),
          },
        };
      }
      if (resumeGeneration) {
        this.invalidateCleanupResume(
          context.runId,
          context.participantId,
          resumeGeneration,
        );
      }
      this.rememberLiveSession(
        context.runId,
        context.participantId,
        liveSession,
        liveExecutionFence
          ? context
          : { ...context, executionFence: null },
        adapter,
        expectedAuthority || authority,
      );
      return success('resumed', {
        session: liveSession,
        mode: 'cleanup-rehydrate',
      });
    } catch (error) {
      const resumeCurrent = this.#cleanupResumeIsCurrent(
        context.runId,
        context.participantId,
        resumeGeneration,
      );
      if (resumeGeneration && resumeCurrent) {
        this.invalidateCleanupResume(
          context.runId,
          context.participantId,
          resumeGeneration,
        );
      }
      return sessionRecoveryRequired(
        error?.message || 'the persisted cleanup session could not be rehydrated',
        {
          adapterId: adapter.adapterId || cleanupRef.adapterId || null,
          code: error?.code || null,
          ...(!resumeCurrent ? { resumeGeneration, late: true } : {}),
        },
      );
    }
  }

  rememberLiveSession(
    runId,
    participantId,
    session,
    context = null,
    adapter = null,
    expectedAuthority = null,
  ) {
    if (runId && participantId && session && adapter) {
      const sessionIdentity = this.sessionIdentityFor(session);
      const key = this.liveSessionKey(runId, participantId);
      const authority = expectedAdapterAuthority(
        this.#adapterAuthority(adapter),
      );
      const expected = expectedAdapterAuthority(expectedAuthority);
      this.liveSessionAuthorities.set(session, Object.freeze({
        runId,
        participantId,
        liveKey: key,
        sessionIdentity,
        adapter,
        authority:
          authority && expected && !authorityMatches(authority, expected)
            ? null
            : authority,
        expectedAuthority: expected,
      }));
      this.liveSessions.set(key, session);
      if (context?.executionFence) {
        this.liveSessionFenceBindings.set(key, Object.freeze({
          executionFence: context.executionFence,
          workspaceRoot: context.cwd ?? context.executionFence.workspaceRoot,
          writeScope: [...(context.writeScope || [])],
          userId: context.userId,
          grantVersion: context.grantVersion,
          authority,
        }));
      } else {
        this.liveSessionFenceBindings.delete(key);
      }
    }
    return session;
  }

  rememberLiveTurn(runId, participantId, turn) {
    if (runId && participantId && turn) {
      this.liveTurns.set(`${runId}\0${participantId}`, turn);
    }
    return turn;
  }

  sessionIdentityFor(session) {
    if (!session || typeof session !== 'object') return null;
    let identity = this.sessionIdentities.get(session);
    if (!identity) {
      this.nextSessionIdentity += 1;
      identity = `relay-session-${this.nextSessionIdentity}`;
      this.sessionIdentities.set(session, identity);
    }
    return identity;
  }

  #findPendingPermission(runId, officialRequestId, sessionKey = null) {
    if (!runId || !officialRequestId) return null;
    if (sessionKey) {
      const scopedKey = livePermissionKey(
        runId,
        officialRequestId,
        sessionKey,
      );
      const scoped = this.pendingPermissions.get(scopedKey);
      if (scoped) return { key: scopedKey, pending: scoped };
    }
    const legacyKey = livePermissionKey(runId, officialRequestId);
    const pending = this.pendingPermissions.get(legacyKey);
    if (pending) {
      const matches = sessionKey
        ? (!pending.sessionKey || pending.sessionKey === sessionKey)
        : !pending.sessionKey;
      if (matches) return { key: legacyKey, pending };
    }
    if (!sessionKey) {
      const unscopedKey = livePermissionKey(
        runId,
        officialRequestId,
        '__legacy_unscoped__',
      );
      const unscoped = this.pendingPermissions.get(unscopedKey);
      if (unscoped) return { key: unscopedKey, pending: unscoped };
    }
    return null;
  }

  #setPendingPermission(runId, officialRequestId, sessionKey, pending) {
    const legacyKey = livePermissionKey(runId, officialRequestId);
    if (!sessionKey) {
      this.pendingPermissions.set(legacyKey, pending);
      return legacyKey;
    }
    const scopedKey = livePermissionKey(runId, officialRequestId, sessionKey);
    if (this.pendingPermissions.has(scopedKey)) {
      this.pendingPermissions.set(scopedKey, pending);
      return scopedKey;
    }
    const legacy = this.pendingPermissions.get(legacyKey);
    if (!legacy || legacy.sessionKey === sessionKey) {
      this.pendingPermissions.set(legacyKey, pending);
      return legacyKey;
    }
    const existingSessionKey = legacy.sessionKey
      || (legacy.session ? this.sessionIdentityFor(legacy.session) : null)
      || '__legacy_unscoped__';
    this.pendingPermissions.delete(legacyKey);
    this.pendingPermissions.set(
      livePermissionKey(runId, officialRequestId, existingSessionKey),
      legacy,
    );
    this.pendingPermissions.set(scopedKey, pending);
    return scopedKey;
  }

  #deletePendingPermission(runId, officialRequestId, sessionKey = null) {
    const found = this.#findPendingPermission(
      runId,
      officialRequestId,
      sessionKey,
    );
    if (found) this.pendingPermissions.delete(found.key);
    return Boolean(found);
  }

  releaseApprovalBinding(approvalId) {
    const binding = this.approvalBindings.get(approvalId);
    if (binding) {
      this.#deletePendingPermission(
        binding.runId,
        binding.officialRequestId,
        binding.sessionKey,
      );
      this.approvalBindings.delete(approvalId);
    }
    return Boolean(binding);
  }

  pruneExpiredPermissionBindings(runId) {
    let removed = 0;
    const now = this.now();
    for (const [key, pending] of this.pendingPermissions) {
      if (
        pending?.runId === runId
        && Number.isFinite(pending.expiresAt)
        && now >= pending.expiresAt
      ) {
        this.pendingPermissions.delete(key);
        if (pending.approvalId) this.approvalBindings.delete(pending.approvalId);
        removed += 1;
      }
    }
    for (const [approvalId, binding] of this.approvalBindings) {
      if (
        binding?.runId === runId
        && Number.isFinite(binding.expiresAt)
        && now >= binding.expiresAt
      ) {
        this.approvalBindings.delete(approvalId);
        removed += 1;
      }
    }
    return removed;
  }

  releaseSessionBindings({ runId, participantId = null } = {}) {
    if (!runId) return 0;
    let removed = 0;
    for (const [approvalId, binding] of this.approvalBindings) {
      if (
        binding?.runId === runId
        && (!participantId || binding.participantId === participantId)
      ) {
        this.#deletePendingPermission(
          binding.runId,
          binding.officialRequestId,
          binding.sessionKey,
        );
        this.approvalBindings.delete(approvalId);
        removed += 1;
      }
    }
    for (const [key, pending] of this.pendingPermissions) {
      if (
        pending?.runId === runId
        && (!participantId || pending.participantId === participantId)
      ) {
        this.pendingPermissions.delete(key);
      }
    }
    for (const key of this.liveSessions.keys()) {
      if (
        key.startsWith(`${runId}\0`)
        && (!participantId || key === `${runId}\0${participantId}`)
      ) {
        const session = this.liveSessions.get(key);
        const sessionKey = this.sessionIdentityFor(session);
        for (const [pendingKey, pending] of this.pendingPermissions) {
          if (pending?.runId === runId && pending?.sessionKey === sessionKey) {
            this.pendingPermissions.delete(pendingKey);
          }
        }
        this.liveSessionAuthorities.delete(session);
        this.liveSessions.delete(key);
        this.liveSessionFenceBindings.delete(key);
        this.liveTurns.delete(key);
      }
    }
    return removed;
  }

  #closeSessionLockKey(session) {
    const sessionIdentity = this.sessionIdentityFor(session);
    return {
      sessionIdentity,
      lockKey: sessionIdentity ? `session\0${sessionIdentity}` : null,
    };
  }

  #currentLiveCloseBinding(adapter, session, {
    runId,
    participantId,
  }) {
    const key = this.liveSessionKey(runId, participantId);
    const { sessionIdentity } = this.#closeSessionLockKey(session);
    const sessionAuthority = this.liveSessionAuthorities.get(session);
    const liveEntries = [...this.liveSessions.entries()]
      .filter(([, value]) => value === session);
    const exactLiveBinding = (
      key
      && sessionIdentity
      && liveEntries.length === 1
      && liveEntries[0][0] === key
      && this.liveSessions.get(key) === session
      && sessionAuthority
      && sessionAuthority.runId === runId
      && sessionAuthority.participantId === participantId
      && sessionAuthority.liveKey === key
      && sessionAuthority.sessionIdentity === sessionIdentity
      && sessionAuthority.adapter === adapter
    );
    if (!exactLiveBinding) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'closeSession requires the exact live session and opening adapter',
        { requirement: 'exactLiveSession' },
      );
    }
    const executionFence = session?.runtimeExecutionFence
      ?? session?.executionFence
      ?? null;
    const liveFence = executionFence && (
      isTrustedCollabExecutionFence(executionFence)
      || this.factoryFenceIdentities.has(executionFence)
      || typeof executionFence.wrapInvocation === 'function'
    );
    const authority = expectedAdapterAuthority(this.#adapterAuthority(adapter));
    const requiresAuthority = Boolean(
      sessionAuthority.authority
      || sessionAuthority.expectedAuthority
      || liveFence,
    );
    const closeSession = adapterOwnOperation(adapter, 'closeSession');
    if (
      (
        requiresAuthority
        && (
          !authority
          || !authority.operations.includes('closeSession')
          || (
            sessionAuthority.authority
            && !authorityMatches(sessionAuthority.authority, authority)
          )
          || (
            sessionAuthority.expectedAuthority
            && !authorityMatches(sessionAuthority.expectedAuthority, authority)
          )
        )
      )
      || (requiresAuthority && !closeSession)
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'trusted closeSession requires the exact live adapter authority',
        { requirement: 'executionFence' },
      );
    }
    const factoryIdentity = liveFence
      ? this.factoryFenceIdentities.get(executionFence)
      : null;
    if (
      liveFence
      && factoryIdentity === undefined
      && !isTrustedCollabExecutionFence(executionFence)
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'closeSession requires the exact factory execution fence',
        { requirement: 'executionFence' },
      );
    }
    return success('bound', {
      key,
      authority,
      closeSession,
      executionFence,
      factoryIdentity,
      liveFence,
    });
  }

  #orphanCloseBinding(adapter, session, {
    runId,
    participantId,
  }) {
    const key = this.liveSessionKey(runId, participantId);
    const liveEntries = [...this.liveSessions.entries()]
      .filter(([, value]) => value === session);
    const authority = expectedAdapterAuthority(this.#adapterAuthority(adapter));
    const closeSession = adapterOwnOperation(adapter, 'closeSession');
    if (
      !key
      || liveEntries.length !== 0
      || !session
      || typeof session !== 'object'
      || (
        nonEmptyString(session.adapterId)
        && session.adapterId !== adapter?.adapterId
      )
      || !authority
      || !authority.operations.includes('closeSession')
      || !closeSession
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'orphan close requires a non-live session and exact adapter authority',
        { requirement: 'executionFence' },
      );
    }
    const executionFence = session?.runtimeExecutionFence
      ?? session?.executionFence
      ?? null;
    const liveFence = executionFence && (
      isTrustedCollabExecutionFence(executionFence)
      || this.factoryFenceIdentities.has(executionFence)
      || typeof executionFence.wrapInvocation === 'function'
    );
    const factoryIdentity = liveFence
      ? this.factoryFenceIdentities.get(executionFence)
      : null;
    if (
      liveFence
      && factoryIdentity === undefined
      && !isTrustedCollabExecutionFence(executionFence)
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'orphan close requires the exact factory execution fence',
        { requirement: 'executionFence' },
      );
    }
    return success('bound', {
      key,
      authority,
      closeSession,
      executionFence,
      factoryIdentity,
      liveFence,
    });
  }

  #releaseClosedLiveSession(session, key, runId, participantId) {
    const sessionKey = this.sessionIdentityFor(session);
    for (const [approvalId, binding] of this.approvalBindings) {
      if (
        binding?.runId === runId
        && binding?.participantId === participantId
        && binding?.sessionKey === sessionKey
      ) {
        this.#deletePendingPermission(
          binding.runId,
          binding.officialRequestId,
          binding.sessionKey,
        );
        this.approvalBindings.delete(approvalId);
      }
    }
    for (const [pendingKey, pending] of this.pendingPermissions) {
      if (
        pending?.runId === runId
        && pending?.participantId === participantId
        && pending?.sessionKey === sessionKey
      ) {
        this.pendingPermissions.delete(pendingKey);
      }
    }
    this.liveSessionAuthorities.delete(session);
    if (this.liveSessions.get(key) === session) {
      this.liveSessions.delete(key);
      this.liveSessionFenceBindings.delete(key);
      this.liveTurns.delete(key);
    }
  }

  async #closeSessionOperation(adapter, session, {
    runId,
    participantId,
    timeoutMs,
  }, orphan, providerLifecycle = null) {
    const bound = orphan
      ? this.#orphanCloseBinding(adapter, session, { runId, participantId })
      : this.#currentLiveCloseBinding(adapter, session, { runId, participantId });
    if (!bound.ok) return bound;
    if (bound.liveFence) {
      const fenceCheck = await validateCollabExecutionFenceHandle(
        bound.executionFence,
        {
          workspaceRoot: session.cwd || bound.executionFence.workspaceRoot,
          writeScope: session.writeScope || bound.executionFence.writeScope,
          userId: session.userId,
          grantVersion: session.grantVersion,
          factoryVerified: bound.factoryIdentity !== undefined,
          trustedIdentity: bound.factoryIdentity,
        },
      );
      if (!fenceCheck.ok) return normalizedFailure(fenceCheck, 'closeSession');
    }
    let receipt;
    try {
      if (bound.closeSession) {
        const providerClose = bound.closeSession.call(adapter, session);
        providerLifecycle?.onProviderStart?.(providerClose);
        const closed = await withTimeout(
          providerClose,
          timeoutMs,
          {
            code: 'session_close_timeout',
            message: `session close for ${participantId || 'unknown participant'} timed out`,
          },
        );
        receipt = receiptLike(closed)
          ? (closed.ok === true
              ? closed
              : normalizedFailure(closed, 'closeSession'))
          : success('closed', { receipt: sanitize(closed ?? null) });
      } else {
        receipt = success('closed');
      }
    } catch (error) {
      return failure(
        'error',
        error?.code || 'adapter_error',
        error?.message || String(error),
      );
    }
    if (!receipt.ok) return receipt;
    if (session && typeof session === 'object') session.closed = true;
    if (orphan) {
      this.liveSessionAuthorities.delete(session);
    } else {
      this.#releaseClosedLiveSession(session, bound.key, runId, participantId);
    }
    return receipt;
  }

  #coordinateCloseSession(adapter, session, {
    runId = session?.runId || null,
    participantId = session?.participantId || null,
    timeoutMs = null,
  } = {}, orphan = false) {
    const { lockKey } = this.#closeSessionLockKey(session);
    if (!lockKey || !runId || !participantId) {
      return Promise.resolve(failure(
        'invalid_request',
        'session_fence_mismatch',
        'closeSession requires the exact managed session identity',
      ));
    }
    if (!orphan) {
      const binding = this.#currentLiveCloseBinding(adapter, session, {
        runId,
        participantId,
      });
      if (!binding.ok) return Promise.resolve(binding);
    }
    const current = this.closeSessionLocks.get(lockKey);
    if (current) {
      if (current.adapter !== adapter || current.session !== session) {
        return Promise.resolve(failure(
          'invalid_request',
          'session_fence_mismatch',
          'closeSession cannot substitute an adapter or session during close',
        ));
      }
      return current.promise;
    }
    if (this.startTurnLocks.has(lockKey)) {
      return Promise.resolve(failure(
        'paused',
        'turn_in_progress',
        'the managed session cannot close while a turn is active',
      ));
    }
    let providerStarted = false;
    let settleProvider;
    const providerSettled = new Promise((resolve) => {
      settleProvider = resolve;
    });
    const providerLifecycle = {
      onProviderStart(providerClose) {
        providerStarted = true;
        Promise.resolve(providerClose).then(settleProvider, settleProvider);
      },
    };
    const entry = {
      adapter,
      orphan,
      promise: null,
      session,
    };
    this.closeSessionLocks.set(lockKey, entry);
    entry.promise = this.#closeSessionOperation(adapter, session, {
      participantId,
      runId,
      timeoutMs,
    }, orphan, providerLifecycle);
    entry.promise.finally(() => {
      if (!providerStarted) settleProvider();
    }).catch(() => {});
    Promise.allSettled([entry.promise, providerSettled]).then(() => {
      if (this.closeSessionLocks.get(lockKey) === entry) {
        this.closeSessionLocks.delete(lockKey);
      }
    });
    return entry.promise;
  }

  closeSession(adapter, session, options = {}) {
    return this.#coordinateCloseSession(adapter, session, options, false);
  }

  #closeOrphanSession(adapter, session, options = {}) {
    return this.#coordinateCloseSession(adapter, session, options, true);
  }

  sessionContext({
    run,
    node,
    participant,
    workspace,
    executionFence,
    adapter = null,
    adapterAuthority = null,
  }) {
    const startGrant = this.startGrantFor(run.runId);
    const normalizedAdapterAuthority = adapter
      ? this.#adapterAuthority(adapter)
      : expectedAdapterAuthority(adapterAuthority);
    const revision =
      Number.isInteger(run.planRevision) && run.planRevision > 0
        ? run.planRevision
        : Number.isInteger(node.nodeRevision) && node.nodeRevision > 0
          ? node.nodeRevision
          : 1;
    const executionFenceObservation = executionFence
      ? createCollabExecutionFenceObservation(executionFence, {
          version: 1,
          revision,
          runId: run.runId,
          planRevision: run.planRevision ?? null,
          nodeId: node.nodeId ?? null,
          nodeRevision: node.nodeRevision ?? null,
          participantId: participant.participantId,
          adapterId: participant.adapterId,
          grantVersion: node.grantVersion || run.grantVersion || 1,
          mode: run.mode ?? null,
          task: run.task ?? null,
          controlRoot: run.controlRoot ?? null,
        })
      : null;
    const approval = this.approvalStores.get(
      this.approvalStoreKey(run.runId, participant.adapterId),
    );
    return {
      controlRoot: run.controlRoot,
      runId: run.runId,
      participantId: participant.participantId,
      participant: clone(participant),
      node: clone(node),
      role: node.role || participant.role,
      cwd: workspace?.path || null,
      model: node.model || participant.model || null,
      effort: node.effort || participant.effort || null,
      writeScope: executionFence?.writeScope || node.writeScope || [],
      executionFence,
      executionFenceObservation,
      expectedAdapterAuthority: normalizedAdapterAuthority,
      userId: startGrant?.userId || run.userId || null,
      grantVersion: node.grantVersion || run.grantVersion || 1,
      sessionId: participant.sessionRef || null,
      permissionApprovals: approval
        ? (this.liveSessions.get(`${run.runId}\0${participant.participantId}`)?.permissionApprovals || [])
        : [],
      permissionApprovalConsumer: approval
        ? (decision) => approval.store.consumePermissionApproval(decision)
        : null,
    };
  }

  async #validateSession(session, {
    adapter,
    participant,
    node,
    workspace,
    executionFence,
  }) {
    if (!session || typeof session !== 'object') {
      return failure('invalid_request', 'invalid_session', 'adapter did not return a session');
    }
    if (session.adapterId && adapter?.adapterId && session.adapterId !== adapter.adapterId) {
      return failure('invalid_request', 'session_adapter_mismatch', 'session belongs to another adapter');
    }
    if (session.participantId && session.participantId !== participant.participantId) {
      return failure('invalid_request', 'session_participant_mismatch', 'session belongs to another participant');
    }
    if (session.role && session.role !== (node.role || participant.role)) {
      return failure('invalid_request', 'session_role_mismatch', 'session role changed');
    }
    if (workspace?.path) {
      const expectedCwd = await realpath(workspace.path);
      const actualCwd = session.cwd ? await realpath(session.cwd).catch(() => null) : null;
      if (actualCwd !== expectedCwd) {
        return failure('invalid_request', 'session_cwd_mismatch', 'session cwd does not match the P5 workspace');
      }
    }
    let fenceObservation = null;
    const observedExecutionFence =
      session.runtimeExecutionFence
      ?? session.executionFence;
    if (observedExecutionFence != null) {
      if (!executionFence) {
        return failure(
          'invalid_request',
          'session_fence_mismatch',
          'adapter returned an execution fence without a live context handle',
          { requirement: 'executionFence' },
        );
      }
      if (observedExecutionFence === executionFence) {
        fenceObservation = {
          observed: true,
          omitted: false,
          custody: 'live-handle',
        };
      } else {
        return failure(
          'invalid_request',
          'session_fence_mismatch',
          'adapter did not return the live execution fence handle used for custody',
          { requirement: 'executionFence' },
        );
      }
    } else if (executionFence) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'adapter omitted the execution fence without a live observation',
        { requirement: 'executionFence' },
      );
    }
    return success('bound', {
      session,
      ...(fenceObservation ? { fenceObservation } : {}),
    });
  }

  async openSession(adapter, context) {
    const authority = expectedAdapterAuthority(
      this.#adapterAuthority(adapter),
    );
    const allowedAuthority = expectedAdapterAuthority(
      context.expectedAdapterAuthority,
    );
    const openSession = adapterOwnOperation(adapter, 'openSession');
    if (context.executionFence || allowedAuthority) {
      if (
        !authority
        || !allowedAuthority
        || !authorityMatches(authority, allowedAuthority)
        || !authority.operations.includes('openSession')
        || !allowedAuthority.operations.includes('openSession')
        || !openSession
      ) {
        return failure(
          'invalid_request',
          'session_fence_mismatch',
          'execution-fenced sessions require the exact core adapter operation',
          { requirement: 'executionFence' },
        );
      }
    }
    if (!openSession) {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'adapter does not implement openSession',
      );
    }
    if (context.executionFence) {
      const factoryIdentity = this.factoryFenceIdentities.get(context.executionFence);
      const fenceCheck = await validateCollabExecutionFenceHandle(
        context.executionFence,
        {
          workspaceRoot: context.cwd,
          writeScope: context.writeScope,
          userId: context.userId,
          grantVersion: context.grantVersion,
          factoryVerified: factoryIdentity !== undefined,
          trustedIdentity: factoryIdentity,
        },
      );
      if (!fenceCheck.ok) return normalizedFailure(fenceCheck, 'openSession');
    }
    try {
      const receipt = await openSession.call(adapter, context);
      if (!receiptLike(receipt)) {
        const bound = await this.#validateSession(receipt, {
          adapter,
          participant: {
            participantId: context.participantId,
          },
          node: { role: context.role },
          workspace: context.cwd ? { path: context.cwd } : null,
          executionFence: context.executionFence,
        });
        if (bound.ok) {
          this.rememberLiveSession(
            context.runId,
            context.participantId,
            bound.session,
            context,
            adapter,
            context.expectedAdapterAuthority,
          );
          return bound;
        }
        return bound;
      }
      if (receipt.ok !== true) return normalizedFailure(receipt, 'openSession');
      if (!receipt.session || !['ready', 'opened'].includes(receipt.status)) {
        return normalizedFailure(receipt, 'openSession', 'invalid_session');
      }
      const bound = await this.#validateSession(receipt.session, {
        adapter,
        participant: { participantId: context.participantId },
        node: { role: context.role },
        workspace: context.cwd ? { path: context.cwd } : null,
        executionFence: context.executionFence,
      });
      if (bound.ok) {
        this.rememberLiveSession(
          context.runId,
          context.participantId,
          bound.session,
          context,
          adapter,
          context.expectedAdapterAuthority,
        );
        return bound;
      }
      return bound;
    } catch (error) {
      return failure(
        'error',
        error?.code || 'adapter_error',
        error?.message || String(error),
        null,
      );
    }
  }

  async resumeSession(adapter, sessionRecord, context) {
    if (!sessionRecord) return failure('not_found', 'session_missing', 'managed session is missing');
    const authority = expectedAdapterAuthority(
      this.#adapterAuthority(adapter),
    );
    const allowedAuthority = expectedAdapterAuthority(
      context.expectedAdapterAuthority,
    );
    const resumeSession = adapterOwnOperation(adapter, 'resumeSession');
    const requiresAuthority = Boolean(
      sessionRecord.executionFence
      || context.executionFence
      || allowedAuthority,
    );
    if (
      requiresAuthority
      && (
        !authority
        || !allowedAuthority
        || !authorityMatches(authority, allowedAuthority)
        || !authority.operations.includes('resumeSession')
        || !allowedAuthority.operations.includes('resumeSession')
      )
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'execution-fenced sessions require the exact core adapter operation',
        { requirement: 'executionFence' },
      );
    }
    if (sessionRecord.executionFence || context.executionFence) {
      const factoryIdentity = this.factoryFenceIdentities.get(context.executionFence);
      const fenceCheck = await validateCollabExecutionFenceHandle(
        context.executionFence,
        {
          workspaceRoot: context.cwd,
          writeScope: context.writeScope,
          userId: context.userId,
          grantVersion: context.grantVersion,
          factoryVerified: factoryIdentity !== undefined,
          trustedIdentity: factoryIdentity,
        },
      );
      if (!fenceCheck.ok) return normalizedFailure(fenceCheck, 'resumeSession');
    }
    const session = {
      ...clone(sessionRecord),
      executionFence: context.executionFence
        ? this.executionFenceRecord(context.executionFence)
        : sessionRecord.executionFence || null,
    };
    if (!resumeSession) {
      if (requiresAuthority) {
        return failure(
          'invalid_request',
          'session_fence_mismatch',
          'execution-fenced sessions require an own resumeSession operation',
          { requirement: 'executionFence' },
        );
      }
      const liveSession = this.rememberLiveSession(
        context.runId,
        context.participantId,
        session,
        context,
        adapter,
        context.expectedAdapterAuthority,
      );
      return success('native', {
        session: liveSession,
        mode: 'resume-handle',
      });
    }
    try {
      const receipt = await resumeSession.call(adapter, session, {
        participantId: context.participantId,
        role: context.role,
        cwd: context.cwd,
        model: context.model ?? undefined,
        effort: context.effort ?? undefined,
        writeScope: context.writeScope,
        userId: context.userId,
        grantVersion: context.grantVersion,
        executionFence: context.executionFence,
        executionFenceObservation: context.executionFenceObservation,
      });
      if (!receiptLike(receipt)) {
        const bound = await this.#validateSession(receipt, {
          adapter,
          participant: { participantId: context.participantId },
          node: { role: context.role },
          workspace: { path: context.cwd },
          executionFence: context.executionFence,
        });
        if (bound.ok) {
          this.rememberLiveSession(
            context.runId,
            context.participantId,
            bound.session,
            context,
            adapter,
            context.expectedAdapterAuthority,
          );
        }
        return bound.ok
          ? success('native', { session: bound.session, mode: 'resume-handle' })
          : bound;
      }
      if (receipt.ok !== true) {
        if (
          ['native_resume_unavailable', 'capability_unsupported']
            .includes(receiptCode(receipt))
        ) {
          this.releaseSessionBindings({
            runId: context.runId,
            participantId: context.participantId,
          });
          return success('rebuild', {
            session: null,
            reason: receipt.message,
            evidence: receipt,
          });
        }
        return normalizedFailure(receipt, 'resumeSession');
      }
      if (receipt.status === 'rebuild_required' || receipt.mode === 'rebuild') {
        this.releaseSessionBindings({
          runId: context.runId,
          participantId: context.participantId,
        });
        return success('rebuild', {
          session: null,
          reason: receipt.reason || 'native resume unavailable',
          evidence: receipt,
        });
      }
      const bound = await this.#validateSession(receipt.session, {
        adapter,
        participant: { participantId: context.participantId },
        node: { role: context.role },
        workspace: { path: context.cwd },
        executionFence: context.executionFence,
      });
      if (bound.ok) {
        this.rememberLiveSession(
          context.runId,
          context.participantId,
          bound.session,
          context,
          adapter,
          context.expectedAdapterAuthority,
        );
      }
      return bound.ok
        ? success('native', { session: bound.session, mode: receipt.mode || 'native' })
        : bound;
    } catch (error) {
      if (
        ['native_resume_unavailable', 'capability_unsupported']
          .includes(receiptCode(error))
      ) {
        this.releaseSessionBindings({
          runId: context.runId,
          participantId: context.participantId,
        });
        return success('rebuild', {
          session: null,
          reason: error?.message || String(error),
          evidence: {
            code: error?.code,
            message: error?.message || String(error),
          },
        });
      }
      return failure(
        error?.code || 'adapter_error',
        error?.code || 'adapter_error',
        error?.message || String(error),
      );
    }
  }

  async startTurn(
    adapter,
    session,
    input,
    {
      artifactInput = null,
      onEffectStart = null,
    } = {},
  ) {
    if (
      !input
      || typeof input.runId !== 'string'
      || input.runId === ''
      || typeof input.participantId !== 'string'
      || input.participantId === ''
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'startTurn requires the managed run and participant identity',
        { requirement: 'executionFence' },
      );
    }
    const key = `${input.runId}\0${input.participantId}`;
    const authority = expectedAdapterAuthority(
      this.#adapterAuthority(adapter),
    );
    const sessionAuthority = this.liveSessionAuthorities.get(session);
    const startTurn = adapterOwnOperation(adapter, 'startTurn');
    if (
      !authority
      || !startTurn
      || !authority.operations.includes('startTurn')
      || this.liveSessions.get(key) !== session
      || !sessionAuthority
      || sessionAuthority.runId !== input.runId
      || sessionAuthority.participantId !== input.participantId
      || sessionAuthority.adapter !== adapter
      || !authorityMatches(sessionAuthority.authority, authority)
      || !authorityMatches(sessionAuthority.expectedAuthority, authority)
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'startTurn requires the exact core live session and adapter authority',
        { requirement: 'executionFence' },
      );
    }
    this.pruneExpiredPermissionBindings(input.runId);
    const sessionIdentity = this.sessionIdentityFor(session);
    const lockKey = `session\0${sessionIdentity}`;
    if (this.startTurnLocks.has(lockKey)) {
      return failure(
        'paused',
        'turn_in_progress',
        'the managed session already has an active turn',
      );
    }
    if (this.closeSessionLocks.has(lockKey)) {
      return failure(
        'paused',
        'close_in_progress',
        'the managed session cannot start a turn while close is in progress',
      );
    }
    const lock = {
      runId: input.runId || null,
      participantId: input.participantId || session?.participantId || null,
      turnId: input.turnId || null,
      startedAt: new Date(this.now()).toISOString(),
    };
    this.startTurnLocks.set(lockKey, lock);
    const liveFenceBinding = this.liveSessionFenceBindings.get(key);
    if (liveFenceBinding) {
      if (
        !authorityMatches(liveFenceBinding.authority, authority)
        || !authorityMatches(sessionAuthority.authority, authority)
      ) {
        this.startTurnLocks.delete(lockKey);
        return failure(
          'invalid_request',
          'session_fence_mismatch',
          'live session fence authority does not match the adapter factory',
          { requirement: 'executionFence' },
        );
      }
      const factoryIdentity = this.factoryFenceIdentities.get(
        liveFenceBinding.executionFence,
      );
      const fenceCheck = await validateCollabExecutionFenceHandle(
        liveFenceBinding.executionFence,
        {
          workspaceRoot: liveFenceBinding.workspaceRoot,
          writeScope: liveFenceBinding.writeScope,
          userId: liveFenceBinding.userId,
          grantVersion: liveFenceBinding.grantVersion,
          factoryVerified: factoryIdentity !== undefined,
          trustedIdentity: factoryIdentity,
        },
      );
      if (!fenceCheck.ok) {
        this.startTurnLocks.delete(lockKey);
        return normalizedFailure(fenceCheck, 'startTurn');
      }
    }
    const hadSessionFence = Object.hasOwn(session || {}, 'executionFence');
    const previousSessionFence = session?.executionFence;
    let attachedLiveFence = false;
    if (liveFenceBinding && session && typeof session === 'object') {
      try {
        session.executionFence = liveFenceBinding.executionFence;
        attachedLiveFence = true;
      } catch {
        this.startTurnLocks.delete(lockKey);
        return failure(
          'invalid_request',
          'session_fence_mismatch',
          'managed session cannot accept the live execution fence',
        );
      }
    }
    let receipt;
    try {
      const adapterInput = artifactInput ? {
        ...input,
        artifactInput,
        messages: [...(input.messages || []), {
          sender: 'relay',
          body: `Accepted upstream Git changes are available for read-only inspection under ${artifactInput.root}. Read ${artifactInput.manifestPath} for changed paths, Git modes, and deletions. File paths in the manifest are relative to their artifactId directory.`,
        }],
      } : input;
      if (typeof onEffectStart === 'function') onEffectStart();
      receipt = await startTurn.call(adapter, session, adapterInput);
    } catch (error) {
      return {
        ...failure('effect_unknown', error?.code || 'adapter_error', error?.message || String(error)),
        callRef: error?.callRef || null,
        evidence: error?.evidence || null,
        sideEffect: error?.sideEffect || 'unknown',
      };
    } finally {
      if (this.startTurnLocks.get(lockKey) === lock) {
        this.startTurnLocks.delete(lockKey);
      }
      if (attachedLiveFence) {
        if (hadSessionFence) {
          session.executionFence = previousSessionFence;
        } else {
          delete session.executionFence;
        }
      }
    }
    const adapterTurn = receiptLike(receipt)
      ? (receipt.turn || receipt.details?.turn || null)
      : null;
    if (adapterTurn) {
      const bindings = [
        ['turnId', input.turnId, true],
        ['attempt', input.turn?.attempt ?? input.attempt, false],
        ['adapterId', session.adapterId || adapter.adapterId || null, false],
        ['participantId', input.participantId || session.participantId || null, false],
        ['sessionId', session.relaySessionId ?? null, false],
        ['officialRef', session.officialRef ?? null, false],
        ['officialSessionId', session.officialSessionId ?? null, false],
      ];
      for (const [field, expected, required] of bindings) {
        if (!required && adapterTurn[field] === undefined) continue;
        if (expected !== undefined && adapterTurn[field] !== expected) {
          return failure(
            'invalid_request',
            'adapter_turn_mismatch',
            `adapter returned ${field} that does not match the current turn or session`,
            { field, expected, actual: adapterTurn[field] },
          );
        }
      }
      if (
        adapterTurn.capabilityBinding !== undefined
        && session.capabilityBinding !== undefined
        && collabConstraintsDigest(adapterTurn.capabilityBinding)
          !== collabConstraintsDigest(session.capabilityBinding)
      ) {
        return failure(
          'invalid_request',
          'adapter_turn_mismatch',
          'adapter returned a turn bound to another session capability',
          { field: 'capabilityBinding' },
        );
      }
      this.rememberLiveTurn(
        input.runId,
        input.participantId,
        adapterTurn,
      );
    }
    if (toolFailed(receipt) || (!receiptLike(receipt) && toolFailed(receipt?.body))) {
      return failure('error', 'mcp_tool_error', 'MCP tool returned an error');
    }
    if (!receiptLike(receipt)) {
      return {
        kind: 'outcome',
        ok: true,
        status: 'completed',
        outcome: receipt?.outcome || 'propose',
        body: clone(receipt?.body ?? null),
        waitingOn: clone(receipt?.waitingOn || []),
        callRef: receipt?.callRef || null,
        evidence: receipt || null,
      };
    }
    if (receipt.ok !== true) {
      const normalized = normalizedFailure(receipt, 'startTurn');
      return receipt.status === 'effect_unknown'
        ? { ...normalized, kind: 'effect_unknown', sideEffect: 'unknown' }
        : normalized;
    }
    if (receipt.status === 'permission_required') {
      const flattenedRequests = [];
      const sessionKey = this.sessionIdentityFor(session);
      for (const rawRequest of receipt.permissionRequests || []) {
        const request = rawRequest?.officialRequestId ? rawRequest : rawRequest?.data;
        if (!request?.officialRequestId) continue;
        if (!request.action) {
          return failure(
            'invalid_request',
            'invalid_adapter_receipt',
            'permission request is missing its normalized action',
          );
        }
        const event = receipt.turn?.events?.find(
          (item) => item.type === 'permission_request'
            && (item.data === request
              || item.data === rawRequest
              || item.data?.officialRequestId === request.officialRequestId),
        ) || null;
        const evidenceInput = {};
        if (Object.hasOwn(event?.data || {}, 'providerAction')) {
          evidenceInput.providerAction = event.data.providerAction;
        } else if (Object.hasOwn(request, 'providerAction')) {
          evidenceInput.providerAction = request.providerAction;
        }
        if (Object.hasOwn(event?.data || {}, 'providerActionDigest')) {
          evidenceInput.providerActionDigest = event.data.providerActionDigest;
        } else if (Object.hasOwn(request, 'providerActionDigest')) {
          evidenceInput.providerActionDigest = request.providerActionDigest;
        }
        const providerEvidence = collabProviderEvidenceDigest(evidenceInput);
        if (!providerEvidence?.digest) {
          return failure(
            'invalid_request',
            providerEvidence?.error || 'provider_action_required',
            providerEvidence?.error
              ? 'provider action and adapter-supplied digest disagree'
              : 'permission request requires an explicit raw provider action or adapter-supplied digest',
          );
        }
        this.#setPendingPermission(
          input.runId,
          request.officialRequestId,
          sessionKey,
          {
            runId: input.runId,
            nodeId: input.node?.nodeId || null,
            turnId: input.turnId,
            participantId: input.participantId || session?.participantId || null,
            sessionKey,
            adapterId: adapter.adapterId || null,
            adapter,
            session,
            officialTurn: receipt.turn || null,
            event,
            requestedActionDigest: collabConstraintsDigest(request.action),
            providerAction: evidenceInput.providerAction,
            providerActionDigest: providerEvidence.digest,
            expiresAt: request.expiresAt,
            request: sanitize(request),
          },
        );
        flattenedRequests.push(request);
      }
      return {
        kind: 'permission_required',
        ok: true,
        status: receipt.status,
        callRef: receipt.turn?.callRef || receipt.callRef || null,
        permissionRequests: sanitize(flattenedRequests),
        evidence: sanitize(receipt),
      };
    }
    if (!['completed', 'waiting'].includes(receipt.status)) {
      return normalizedFailure(receipt, 'startTurn', 'invalid_adapter_receipt');
    }
    const payload = parseStructuredResult(
      receipt.result || receipt.turn?.result || null,
      { adapterId: adapter.adapterId || session.adapterId || null },
    );
    if (!payload) {
      return normalizedFailure(
        {
          ...receipt,
          ok: false,
          status: 'error',
          code: 'missing_result',
          message: 'adapter completed without a current-turn result',
        },
        'startTurn',
        'missing_result',
      );
    }
    const outcome = ['wait', 'propose', 'fail'].includes(payload.outcome)
      ? payload.outcome
      : (receipt.status === 'waiting' ? 'wait' : 'propose');
    return {
      kind: outcome === 'fail' ? 'failure' : 'outcome',
      ok: outcome !== 'fail',
      status: receipt.status,
      outcome,
      body: clone(payload.body ?? null),
      waitingOn: clone(payload.waitingOn || []),
      callRef: receipt.turn?.callRef || receipt.callRef || null,
      evidence: {
        turn: sanitize(receipt.turn || null),
        events: sanitize(receipt.events || []),
        audit: sanitize(receipt.audit || null),
      },
      ...(Array.isArray(payload.permissionDenials)
        ? { permissionDenials: clone(payload.permissionDenials) }
        : {}),
      code: outcome === 'fail' ? (payload.code || 'turn_failed') : null,
      message: outcome === 'fail' ? (payload.message || 'adapter reported failure') : null,
    };
  }

  async readEvents(adapter, turn, cursor = 0, recovery = null) {
    const readEvents = adapterOwnOperation(adapter, 'readEvents');
    if (!readEvents) {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'adapter does not implement readEvents',
      );
    }
    try {
      return await readEvents.call(adapter, turn, cursor, recovery);
    } catch (error) {
      return failure(
        'error',
        error?.code || 'adapter_error',
        error?.message || String(error),
      );
    }
  }

  async createPermissionApprovals({
    run,
    node,
    turn,
    participant,
    session,
    executionFence,
    permissionRequests = [],
  }) {
    this.pruneExpiredPermissionBindings(run.runId);
    const storeReceipt = await this.ensureApprovalStore({
      run,
      adapterId: participant.adapterId,
    });
    if (!storeReceipt.ok) return storeReceipt;
    const grant = this.startGrantFor(run.runId);
    const now = this.now();
    const approvals = [];
    const sessionKey = this.sessionIdentityFor(session);
    for (const request of permissionRequests) {
      const officialRequestId = request?.officialRequestId;
      const live = this.#findPendingPermission(
        run.runId,
        officialRequestId,
        sessionKey,
      )?.pending || null;
      const providerAction = live?.providerAction
        ?? live?.event?.data?.providerAction
        ?? live?.request?.providerAction;
      const providerActionDigest = live?.providerActionDigest
        ?? live?.event?.data?.providerActionDigest
        ?? request?.providerActionDigest;
      const providerEvidence = collabProviderEvidenceDigest({
        ...(providerAction !== undefined ? { providerAction } : {}),
        ...(providerActionDigest !== undefined ? { providerActionDigest } : {}),
      });
      const sourceProviderActionDigest = live?.event?.data?.providerActionDigest
        ?? live?.request?.providerActionDigest;
      if (
        !officialRequestId
        || !live?.event
        || !request.action
        || live.runId !== run.runId
        || live.nodeId !== node.nodeId
        || live.turnId !== turn.turnId
        || live.adapterId !== participant.adapterId
        || live.requestedActionDigest !== collabConstraintsDigest(request.action)
        || !providerEvidence?.digest
        || live.providerActionDigest !== providerEvidence.digest
        || (
          sourceProviderActionDigest !== undefined
          && sourceProviderActionDigest !== live.providerActionDigest
        )
      ) {
        return failure(
          'permission_binding_unavailable',
          'permission_binding_unavailable',
          'official permission request must match the current run, node, turn, adapter, and action',
        );
      }
      const fixedParticipant = [
        ...(run.constraints?.participants || []),
        ...(run.constraints?.allowedParticipants || []),
      ].find((item) => item.participantId === participant.participantId);
      const participantWriteScope = fixedParticipant?.writeScope || [];
      const nodeWriteScope = node.writeScope || [];
      const executionFenceWriteScope = executionFence?.writeScope || [];
      const effectiveWriteScope = collabEffectiveWriteScope(
        participantWriteScope,
        nodeWriteScope,
        executionFenceWriteScope,
      );
      const workspaceHandle = {
        runId: run.runId,
        nodeId: node.nodeId,
        turnId: turn.turnId,
        participantId: participant.participantId,
        sessionKey,
        workspaceRoot: executionFence?.workspaceRoot || session?.cwd || null,
      };
      const requestedExpiry = Number.isFinite(request.expiresAt)
        ? request.expiresAt
        : Math.min(now + 5 * 60_000, grant.expiresAt);
      const expiresAt = Math.min(requestedExpiry, grant.expiresAt);
      if (expiresAt <= now) {
        return failure('paused', 'approval_expired', 'official permission request has expired');
      }
      const providerEventSeq = Number.isSafeInteger(live.event.seq)
        ? live.event.seq
        : null;
      const providerEventIdentity = {
        seq: providerEventSeq,
        officialRequestId,
        actionDigest: collabConstraintsDigest(request.action),
        providerActionDigest: providerEvidence.digest,
        turnId: turn.turnId,
        nodeId: node.nodeId,
        participantId: participant.participantId,
        adapterId: participant.adapterId,
      };
      const requested = await storeReceipt.store.requestApproval({
        trustedChannel: true,
        actor: {
          kind: 'participant',
          id: node.participantId,
          participantId: node.participantId,
          authenticated: true,
        },
        officialRequestId,
        runId: run.runId,
        nodeId: node.nodeId,
        turnId: turn.turnId,
        grantVersion: node.grantVersion || 1,
        sessionKey: workspaceHandle.sessionKey,
        writeScope: effectiveWriteScope,
        participantWriteScope,
        nodeWriteScope,
        executionFenceWriteScope,
        effectiveWriteScope,
        workspaceHandle,
        ...(providerAction !== undefined ? { providerAction } : {}),
        providerActionDigest: providerEvidence.digest,
        providerEventSeq,
        action: request.action,
        expiresAt,
      });
      if (!requested?.ok || !requested.approval) {
        return normalizedFailure(
          requested,
          'requestApproval',
          'permission_binding_unavailable',
        );
      }
      const approval = {
        ...sanitize(requested.approval),
        nodeRevision: turn.nodeRevision,
      };
      live.approvalActionDigest = approval.actionDigest;
      live.providerActionDigest = approval.providerActionDigest;
      live.policyDigest = approval.policyDigest;
      live.workspaceDigest = approval.workspaceDigest;
      live.executionFence = executionFence;
      live.approvalId = approval.approvalId;
      live.expiresAt = approval.expiresAt;
      live.sessionKey = approval.sessionKey;
      live.providerEventIdentity = clone(
        approval.providerEventIdentity || providerEventIdentity,
      );
      live.event.permissionIdentity = clone(live.providerEventIdentity);
      this.approvalBindings.set(approval.approvalId, {
        runId: run.runId,
        nodeId: node.nodeId,
        turnId: turn.turnId,
        participantId: participant.participantId,
        adapterId: participant.adapterId,
        officialRequestId,
        providerEventSeq,
        providerEventIdentity: clone(live.providerEventIdentity),
        sessionKey: approval.sessionKey,
        actionDigest: approval.actionDigest,
        providerActionDigest: approval.providerActionDigest,
        policyDigest: approval.policyDigest,
        workspaceDigest: approval.workspaceDigest,
        expiresAt: approval.expiresAt,
      });
      session.permissionApprovals ||= [];
      if (
        !session.permissionApprovals.some(
          (item) => item.approvalId === approval.approvalId,
        )
      ) {
        session.permissionApprovals.push(clone(approval));
      }
      approvals.push(approval);
    }
    return success('pending', { approvals });
  }

  async authorizePendingApproval({
    run,
    pendingApproval,
    identity,
    decision,
    requestId,
  }) {
    this.pruneExpiredPermissionBindings(run.runId);
    const storeReceipt = await this.ensureApprovalStore({
      run,
      adapterId: pendingApproval.adapterId,
    });
    if (!storeReceipt.ok) return storeReceipt;
    const binding = this.approvalBindings.get(pendingApproval.approvalId);
    if (
      !binding
      || binding.runId !== run.runId
      || binding.officialRequestId !== pendingApproval.officialRequestId
      || binding.turnId !== pendingApproval.turnId
      || binding.participantId !== pendingApproval.participantId
    ) {
      return failure(
        'permission_binding_unavailable',
        'permission_binding_unavailable',
        'internal approvalId is not bound to the requested official request and turn',
      );
    }
    const live = this.#findPendingPermission(
      run.runId,
      binding.officialRequestId,
      binding.sessionKey,
    )?.pending || null;
    if (!live?.event || !live.adapter) {
      return failure(
        'permission_transport_unavailable',
        'permission_transport_unavailable',
        'the official permission request is not live in this scheduler process',
      );
    }
    if (
      live.runId !== run.runId
      || live.nodeId !== pendingApproval.nodeId
      || live.turnId !== pendingApproval.turnId
      || live.adapterId !== pendingApproval.adapterId
      || live.approvalActionDigest !== pendingApproval.actionDigest
      || live.providerActionDigest !== pendingApproval.providerActionDigest
      || live.approvalId !== pendingApproval.approvalId
    ) {
      return failure(
        'permission_binding_unavailable',
        'permission_binding_unavailable',
        'live official request no longer matches the pending approval binding',
      );
    }
    const current = storeReceipt.store.getApproval(pendingApproval.approvalId);
    const projectedTurns = Array.isArray(run.turns) && run.turns.length > 0
      ? run.turns
      : null;
    const turn = projectedTurns
      ? projectedTurns.find((item) => item.turnId === pendingApproval.turnId)
      : {
          turnId: pendingApproval.turnId,
          nodeId: pendingApproval.nodeId,
          nodeRevision: pendingApproval.nodeRevision,
          participantId: pendingApproval.participantId,
        };
    const node = turn
      ? (
          projectedTurns
            ? (run.nodes || []).find((item) => item.nodeId === turn.nodeId)
            : {
                nodeId: pendingApproval.nodeId,
                participantId: pendingApproval.participantId,
                nodeRevision: pendingApproval.nodeRevision,
                grantVersion: pendingApproval.grantVersion,
                writeScope: pendingApproval.nodeWriteScope,
              }
        )
      : null;
    const participant = node
      ? [
          ...(run.constraints?.participants || []),
          ...(run.constraints?.allowedParticipants || []),
        ].find((item) => item.participantId === node.participantId)
      : null;
    if (
      !current
      || current.runId !== pendingApproval.runId
      || current.nodeId !== pendingApproval.nodeId
      || current.turnId !== pendingApproval.turnId
      || current.participantId !== pendingApproval.participantId
      || current.userId !== identity?.id
      || current.grantVersion !== pendingApproval.grantVersion
      || current.actionDigest !== pendingApproval.actionDigest
      || current.providerActionDigest !== pendingApproval.providerActionDigest
      || current.expiresAt !== pendingApproval.expiresAt
      || current.policyDigest !== pendingApproval.policyDigest
      || current.workspaceDigest !== pendingApproval.workspaceDigest
      || collabConstraintsDigest(current.participantWriteScope)
        !== collabConstraintsDigest(pendingApproval.participantWriteScope)
      || collabConstraintsDigest(current.nodeWriteScope)
        !== collabConstraintsDigest(pendingApproval.nodeWriteScope)
      || collabConstraintsDigest(current.executionFenceWriteScope)
        !== collabConstraintsDigest(pendingApproval.executionFenceWriteScope)
      || collabConstraintsDigest(current.effectiveWriteScope)
        !== collabConstraintsDigest(pendingApproval.effectiveWriteScope)
      || collabConstraintsDigest(current.workspaceHandle)
        !== collabConstraintsDigest(pendingApproval.workspaceHandle)
      || collabConstraintsDigest(current.action)
        !== collabConstraintsDigest(pendingApproval.action)
      || collabConstraintsDigest(current.action) !== current.actionDigest
    ) {
      return failure(
        'paused',
        'approval_mismatch',
        'approval no longer matches the official request, user, turn, action, grant, or TTL',
      );
    }
    if (
      !turn
      || !node
      || !participant
      || turn.nodeId !== node.nodeId
      || turn.nodeRevision !== pendingApproval.nodeRevision
      || node.nodeRevision !== pendingApproval.nodeRevision
      || node.participantId !== pendingApproval.participantId
      || participant.adapterId !== pendingApproval.adapterId
      || current.participantId !== pendingApproval.participantId
      || current.userId !== identity?.id
      || current.grantVersion !== (node.grantVersion || 1)
    ) {
      return failure(
        'stale_turn',
        'stale_turn',
        'approval is not bound to the current user, participant, node, turn, or grant',
      );
    }
    const liveProviderAction = live.providerAction
      ?? live.event?.data?.providerAction
      ?? live.request?.providerAction;
    const liveProviderEvidence = collabProviderEvidenceDigest({
      ...(liveProviderAction !== undefined
        ? { providerAction: liveProviderAction }
        : {}),
      providerActionDigest: live.providerActionDigest
        ?? live.event?.data?.providerActionDigest
        ?? live.request?.providerActionDigest,
    });
    if (
      !liveProviderEvidence?.digest
      || liveProviderEvidence.digest !== current.providerActionDigest
    ) {
      return failure(
        'paused',
        'permission_rebind_required',
        'live provider action does not carry the exact approved digest and must be requested again',
      );
    }
    const effectiveWriteScope = collabEffectiveWriteScope(
      participant.writeScope || [],
      node.writeScope || [],
      live.executionFence?.writeScope || [],
    );
    const workspaceHandle = {
      runId: run.runId,
      nodeId: node.nodeId,
      turnId: turn.turnId,
      participantId: node.participantId,
      sessionKey: live.sessionKey || null,
      workspaceRoot: live.executionFence?.workspaceRoot
        || live.session?.cwd
        || null,
    };
    if (
      collabConstraintsDigest(effectiveWriteScope)
        !== collabConstraintsDigest(current.effectiveWriteScope)
      || collabConstraintsDigest(workspaceHandle) !== current.workspaceDigest
    ) {
      return failure(
        'paused',
        'permission_binding_changed',
        'effective node scope or workspace handle changed after approval',
      );
    }
    const currentPolicy = executionPolicyForProfile(pendingApproval.adapterId);
    if (collabConstraintsDigest(currentPolicy) !== current.policyDigest) {
      return failure(
        'paused',
        'policy_changed',
        'execution policy changed after approval',
      );
    }
    if (decision === 'allow') {
      if (effectiveWriteScope.length === 0) {
        return failure(
          'paused',
          'write_scope_intersection_empty',
          'participant, node, and execution-fence scopes have no common write boundary',
        );
      }
      if (
        current.action.kind === 'file_write'
        && !effectiveWriteScope.some((scope) =>
          collabWriteScopeAllows([scope], current.action.path))
      ) {
        return failure(
          'paused',
          'user_constraint_violation',
          'approved write path is outside the effective participant, node, and fence scope',
        );
      }
      const policyCheck = validateExecutionAction(
        pendingApproval.adapterId,
        current.action,
      );
      if (!policyCheck.ok) return normalizedFailure(policyCheck, 'respondPermission');
      if (live.executionFence) {
        const factoryIdentity = this.factoryFenceIdentities.get(live.executionFence);
        const fenceCheck = await validateCollabExecutionFenceHandle(
          live.executionFence,
          {
            workspaceRoot: workspaceHandle.workspaceRoot,
            writeScope: live.executionFence.writeScope,
            userId: current.userId,
            grantVersion: current.grantVersion,
            factoryVerified: factoryIdentity !== undefined,
            trustedIdentity: factoryIdentity,
          },
        );
        if (!fenceCheck.ok) return normalizedFailure(fenceCheck, 'respondPermission');
      }
    }
    const authorized = await storeReceipt.store.authorizeApproval({
      trustedChannel: true,
      actor: identity,
      approvalId: pendingApproval.approvalId,
      decision,
      requestId,
      actionDigest: current.actionDigest,
      providerActionDigest: current.providerActionDigest,
      policyDigest: current.policyDigest,
    });
    if (!authorized?.ok) {
      return normalizedFailure(authorized, 'authorizeApproval');
    }
    const respondPermission = adapterOwnOperation(
      live.adapter,
      'respondPermission',
    );
    if (!respondPermission) {
      return failure(
        'capability_unavailable',
        'capability_unavailable',
        'adapter does not implement respondPermission',
      );
    }
    const responded = await respondPermission.call(live.adapter, live.event, {
      trustedChannel: true,
      actor: identity,
      decision,
      runId: pendingApproval.runId,
      turnId: pendingApproval.turnId,
      approvalId: pendingApproval.approvalId,
      actionDigest: pendingApproval.actionDigest,
      providerActionDigest: pendingApproval.providerActionDigest,
      policyDigest: pendingApproval.policyDigest,
      workspaceDigest: pendingApproval.workspaceDigest,
      grantVersion: pendingApproval.grantVersion,
      expiresAt: pendingApproval.expiresAt,
    });
    if (!responded?.ok) {
      return normalizedFailure(responded, 'respondPermission');
    }
    if (responded.status === 'permission_required') {
      const sessionKey = live.sessionKey || this.sessionIdentityFor(live.session);
      const validatedNext = nextPermissionRequestsFromEvidence(responded, {
        runId: pendingApproval.runId,
        nodeId: pendingApproval.nodeId,
        turnId: pendingApproval.turnId,
        participantId: pendingApproval.participantId,
        adapterId: pendingApproval.adapterId,
      });
      if (!validatedNext.ok) return validatedNext;
      const nextRequests = new Map();
      for (const { event, request } of validatedNext.requests) {
        const officialRequestId = request?.officialRequestId;
        const key = livePermissionKey(
          run.runId,
          officialRequestId,
          sessionKey,
        );
        const providerAction = event?.data?.providerAction ?? request.providerAction;
        const providerActionDigest = event?.data?.providerActionDigest
          ?? request.providerActionDigest;
        const providerEvidence = collabProviderEvidenceDigest({
          ...(providerAction !== undefined ? { providerAction } : {}),
          ...(providerActionDigest !== undefined ? { providerActionDigest } : {}),
        });
        if (!providerEvidence?.digest) {
          return failure(
            'effect_unknown',
            providerEvidence?.error || 'provider_action_required',
            'next permission request requires explicit provider-action evidence',
          );
        }
        if (
          nextRequests.has(key)
          || this.#findPendingPermission(
            run.runId,
            officialRequestId,
            sessionKey,
          )
        ) {
          return failure(
            'effect_unknown',
            'effect_unknown',
            'next permission request must have a fresh ID',
          );
        }
        nextRequests.set(key, {
          ...live,
          officialTurn: responded.turn || live.officialTurn,
          event,
          requestedActionDigest: collabConstraintsDigest(request.action),
          providerAction,
          providerActionDigest: providerEvidence.digest,
          approvalId: null,
          expiresAt: request.expiresAt,
          request: sanitize(request),
        });
      }
      if (nextRequests.size === 0) {
        return failure('effect_unknown', 'effect_unknown', 'continuation has no next permission request');
      }
      for (const [key, pending] of nextRequests) {
        const officialRequestId = pending.request.officialRequestId;
        this.#setPendingPermission(
          run.runId,
          officialRequestId,
          sessionKey,
          pending,
        );
      }
      this.releaseApprovalBinding(pendingApproval.approvalId);
      return success('permission_required', {
        decision,
        session: live.session,
        permissionRequests: Array.from(nextRequests.values(), ({ request }) => request),
        evidence: sanitize(responded),
        termination: sanitize(responded.termination || {
          exited: false,
          status: 'permission_required',
        }),
      });
    }
    const continuation = permissionContinuationEvidence(responded, {
      turnId: pendingApproval.turnId,
      adapterId: pendingApproval.adapterId,
      decision,
    });
    if (!continuation.ok) return continuation;
    if (decision === 'deny') {
      this.releaseApprovalBinding(pendingApproval.approvalId);
      return success('denied', {
        decision,
        evidence: sanitize(responded),
        termination: sanitize(continuation.termination),
      });
    }
    const payload = continuation.result;
    if (!payload) {
      return failure(
        'error',
        'missing_result',
        'allowed permission did not produce a current-turn result',
      );
    }
    this.releaseApprovalBinding(pendingApproval.approvalId);
    return success('resumed', {
      decision,
      outcome: ['wait', 'propose', 'fail'].includes(payload.outcome)
        ? payload.outcome
        : 'propose',
      body: clone(payload.body ?? null),
      waitingOn: clone(payload.waitingOn || []),
      evidence: sanitize(responded),
      termination: sanitize(continuation.termination),
      ...(continuation.permissionDenials.length > 0
        ? { permissionDenials: clone(continuation.permissionDenials) }
        : {}),
    });
  }

  async reconcilePermissionDecision({
    run,
    pendingApproval,
    adapter,
    session = null,
    cursor = 0,
    durableAcknowledgements = [],
  }) {
    const binding = this.approvalBindings.get(pendingApproval?.approvalId) || null;
    const sessionKey = pendingApproval?.sessionKey
      || binding?.sessionKey
      || (session ? this.sessionIdentityFor(session) : null);
    const live = this.#findPendingPermission(
      run.runId,
      pendingApproval?.officialRequestId,
      sessionKey,
    )?.pending || null;
    if (
      binding
      && (
        binding.officialRequestId !== pendingApproval.officialRequestId
        || binding.turnId !== pendingApproval.turnId
        || binding.providerActionDigest !== pendingApproval.providerActionDigest
      )
    ) {
      return failure(
        'paused',
        'permission_recovery_mismatch',
        'recovery approval binding changed before official-event reconciliation',
      );
    }
    const turnCandidates = [
      live?.officialTurn,
      session?.activeTurn,
      ...(Array.isArray(session?.turns) ? session.turns : []),
    ].filter((turn) => (
      turn?.turnId === pendingApproval.turnId
      && (!turn.adapterId || turn.adapterId === pendingApproval.adapterId)
      && Array.isArray(turn.events)
    ));
    const officialTurn = turnCandidates[0] || {
      turnId: pendingApproval.turnId,
      adapterId: pendingApproval.adapterId,
      events: [],
    };
    const durableSessionIds = new Set([
      officialTurn.officialRef,
      officialTurn.sessionId,
      session?.officialRef,
      session?.officialSessionId,
      session?.relaySessionId,
    ].filter(nonEmptyString));
    if (nonEmptyString(pendingApproval?.sessionKey)) {
      durableSessionIds.add(pendingApproval.sessionKey);
    }
    const recoveryBinding = {
      officialRequestId: pendingApproval?.officialRequestId,
      approvalId: pendingApproval?.approvalId,
      runId: pendingApproval?.runId,
      nodeId: pendingApproval?.nodeId,
      turnId: pendingApproval?.turnId,
      participantId: pendingApproval?.participantId,
      decision: pendingApproval?.decision,
      actionDigest: pendingApproval?.actionDigest,
      providerActionDigest: pendingApproval?.providerActionDigest,
      providerEventSeq: pendingApproval?.providerEventSeq,
      providerEventIdentity: clone(
        pendingApproval?.providerEventIdentity || null,
      ),
      grantVersion: pendingApproval?.grantVersion,
      expiresAt: pendingApproval?.expiresAt,
      sessionIds: [...durableSessionIds],
    };
    const read = await this.readEvents(
      adapter,
      officialTurn,
      cursor,
      recoveryBinding,
    );
    if (!read?.ok) return normalizedFailure(read, 'readEvents');
    const events = Array.isArray(read.events)
      ? sanitize(read.events)
      : (Array.isArray(read.result?.events)
          ? sanitize(read.result.events)
          : (Array.isArray(read.data?.events) ? sanitize(read.data.events) : []));
    const persistedEvents = Array.isArray(officialTurn.events)
      ? officialTurn.events
      : [];
    const foreignTurn = events.find((event) => (
      event?.turnId !== undefined
      && event.turnId !== pendingApproval.turnId
    ));
    if (foreignTurn) {
      return failure(
        'paused',
        'permission_recovery_mismatch',
        'official event evidence belongs to another turn',
      );
    }
    const providerAcknowledgements = events.filter((event) => (
      event?.type === 'authorization_ack'
      || event?.type === 'authorization.ack'
    ));
    const persistedAcknowledgements = persistedEvents.filter((event) => (
      event?.type === 'authorization_ack'
      || event?.type === 'authorization.ack'
    ));
    const durableAckEvidence = Array.isArray(durableAcknowledgements)
      ? durableAcknowledgements.filter((event) => (
          event?.type === 'authorization_ack'
          || event?.type === 'authorization.ack'
        ))
      : [];
    const acknowledgements = [
      ...providerAcknowledgements,
      ...persistedAcknowledgements,
      ...durableAckEvidence,
    ];
    const completeAcknowledgements = acknowledgements.filter(
      completeRecoveryAcknowledgement,
    );
    const acknowledgementMatches = (event) =>
      recoveryAcknowledgementMatches(event, recoveryBinding);
    const conflictingAcknowledgement = completeAcknowledgements.find((event) => {
      const data = event.data || {};
      const sameRequest = (
        data.officialRequestId === pendingApproval.officialRequestId
        || data.approvalId === pendingApproval.approvalId
      );
      return sameRequest && !acknowledgementMatches(event);
    });
    if (conflictingAcknowledgement) {
      return failure(
        'paused',
        'permission_recovery_mismatch',
        'official acknowledgement reused the request with different approval evidence',
      );
    }
    const exactAcknowledgement = completeAcknowledgements.reduce(
      (earliest, event) => (
        acknowledgementMatches(event)
        && (
          !earliest
          || event.seq < earliest.seq
        )
          ? event
          : earliest
      ),
      null,
    );
    if (!exactAcknowledgement) {
      return failure(
        'paused',
        completeAcknowledgements.length > 0
          ? 'permission_recovery_mismatch'
          : 'permission_decision_unconfirmed',
        completeAcknowledgements.length > 0
          ? 'official acknowledgement does not match the exact pending approval'
          : 'official events do not prove that the decision was delivered',
      );
    }
    const acknowledgementOrderingSequence = exactAcknowledgement.seq;
    const resultIndex = events.findLastIndex((event) => event?.type === 'result');
    const resultEntry = resultIndex >= 0 ? events[resultIndex] : null;
    const recoveryCursorValue = (
      Number.isSafeInteger(cursor)
      && cursor >= 0
    ) ? cursor : 0;
    const allowUnanchoredPostCursor = (
      acknowledgementOrderingSequence <= recoveryCursorValue
    );
    const windowTerminationOrdering = earliestTerminationAfterAcknowledgement(
      events,
      exactAcknowledgement,
      {
        acknowledgementMatches,
        postCursorStartIndex: -1,
        allowUnanchoredPostCursor,
      },
    );
    const persistedCursorIndex = persistedEvents.reduce(
      (found, event, index) => (
        Number.isSafeInteger(event?.seq)
        && event.seq <= recoveryCursorValue
          ? index
          : found
      ),
      -1,
    );
    const persistedTerminationOrdering = earliestTerminationAfterAcknowledgement(
      persistedEvents,
      exactAcknowledgement,
      {
        acknowledgementMatches,
        postCursorStartIndex: persistedCursorIndex,
        allowUnanchoredPostCursor,
      },
    );
    if (
      windowTerminationOrdering.orderingUnproven
      || persistedTerminationOrdering.orderingUnproven
    ) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'official termination ordering cannot be proven across mixed event sources',
      );
    }
    const windowTermination = windowTerminationOrdering.boundary;
    const persistedTermination = persistedTerminationOrdering.boundary;
    const combinedTermination = earliestTerminationBoundary(
      windowTermination,
      persistedTermination,
    );
    if (combinedTermination.orderingUnproven) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'official termination ordering is ambiguous across mixed event sources',
      );
    }
    const terminationBoundary = combinedTermination.boundary;
    const terminationBoundarySource = (
      terminationBoundary
      && terminationBoundary === windowTermination
    ) ? 'window' : 'persisted';
    const terminationEntry = terminationBoundary?.event || null;
    const termination = terminationEntry?.data
      ?? terminationEvidenceOf({ turn: officialTurn });
    if (!Number.isSafeInteger(pendingApproval.providerEventSeq)) {
      return failure(
        'effect_unknown',
        'runtime_state_corrupt',
        'durable permission approval has no exact provider event sequence',
      );
    }
    const allPermissionEvents = events.filter(
      (event) => event?.type === 'permission_request',
    );
    const permissionSequenceCounts = new Map();
    for (const event of allPermissionEvents) {
      if (!Number.isSafeInteger(event.seq)) continue;
      permissionSequenceCounts.set(
        event.seq,
        (permissionSequenceCounts.get(event.seq) || 0) + 1,
      );
    }
    if ([...permissionSequenceCounts.values()].some((count) => count > 1)) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'official permission events reused a provider sequence and cannot be consumed exactly',
      );
    }
    const consumedPermissionEvents = allPermissionEvents.filter((event) =>
      permissionEventMatchesApproval(event, pendingApproval));
    if (consumedPermissionEvents.length !== 1) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        consumedPermissionEvents.length === 0
          ? 'official permission event matching the durable approval is missing'
          : 'official permission event identity is ambiguous',
      );
    }
    const consumedPermissionEvent = consumedPermissionEvents[0];
    const permissionEvents = allPermissionEvents.filter(
      (event) => event !== consumedPermissionEvent,
    );
    if (permissionEvents.length > 0) {
      const permissionRequests = permissionEvents.map((event) => event.data);
      const validated = nextPermissionRequestsFromEvidence({
        ok: true,
        status: 'permission_required',
        turn: { turnId: pendingApproval.turnId },
        events,
        permissionRequests,
      }, {
        runId: pendingApproval.runId,
        nodeId: pendingApproval.nodeId,
        turnId: pendingApproval.turnId,
        participantId: pendingApproval.participantId,
        adapterId: pendingApproval.adapterId,
      });
      if (!validated.ok) return validated;
      for (const { event, request } of validated.requests) {
        const providerAction = event?.data?.providerAction ?? request.providerAction;
        const providerActionDigest = event?.data?.providerActionDigest
          ?? request.providerActionDigest;
        const providerEvidence = collabProviderEvidenceDigest({
          ...(providerAction !== undefined ? { providerAction } : {}),
          ...(providerActionDigest !== undefined ? { providerActionDigest } : {}),
        });
        if (!providerEvidence?.digest) {
          return failure(
            'paused',
            providerEvidence?.error || 'provider_action_required',
            'recovered permission request requires explicit provider-action evidence',
          );
        }
        const existing = this.#findPendingPermission(
          run.runId,
          request.officialRequestId,
          sessionKey,
        )?.pending || null;
        if (
          existing
          && (
            existing.turnId !== pendingApproval.turnId
            || existing.providerActionDigest !== providerEvidence.digest
          )
        ) {
          return failure(
            'paused',
            'permission_recovery_mismatch',
            'recovered permission request reused an ID with different turn or content',
          );
        }
        this.#setPendingPermission(
          run.runId,
          request.officialRequestId,
          sessionKey,
          {
            runId: run.runId,
            nodeId: pendingApproval.nodeId,
            turnId: pendingApproval.turnId,
            participantId: pendingApproval.participantId,
            sessionKey,
            adapterId: pendingApproval.adapterId,
            adapter,
            session,
            officialTurn: {
              ...officialTurn,
              permissionRequests,
            },
            event,
            requestedActionDigest: collabConstraintsDigest(request.action),
            providerAction,
            providerActionDigest: providerEvidence.digest,
            approvalId: null,
            expiresAt: request.expiresAt,
            request: sanitize(request),
          },
        );
      }
      return success('recovered', {
        decision: pendingApproval.decision,
        status: 'permission_required',
        permissionRequests: clone(permissionRequests),
        session,
        evidence: {
          source: 'readEvents',
          events: clone(events),
          acknowledgement: clone(exactAcknowledgement),
        },
        termination: clone(terminationEntry?.data || null),
        cursor: recoveryCursor(read, events, cursor),
      });
    }
    if (!termination) {
      return success('decision_delivered', {
        decision: pendingApproval.decision,
        evidence: {
          source: 'readEvents',
          events: clone(events),
          acknowledgement: clone(exactAcknowledgement),
        },
        cursor: recoveryCursor(read, events, cursor),
      });
    }
    if (pendingApproval.decision === 'deny') {
      return success('denied', {
        decision: 'deny',
        evidence: {
          source: 'readEvents',
          events: clone(events),
          acknowledgement: clone(exactAcknowledgement),
        },
        termination: clone(termination),
        cursor: recoveryCursor(read, events, cursor),
      });
    }
    if (!resultEntry) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'official decision was acknowledged without a current-turn result',
      );
    }
    const resultOrdering = permissionResultOrdering({
      resultEntry,
      resultIndex,
      terminationBoundary,
      source: terminationBoundarySource,
      windowTermination,
      persistedTermination,
      persistedEvents,
    });
    if (resultOrdering.unproven) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'permission result and termination ordering cannot be proven across mixed event sources',
      );
    }
    if (resultOrdering.late) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'permission result was observed after turn termination',
      );
    }
    const result = resultEntry.data
      ?? resultEntry.result
      ?? resultEntry.text;
    const {
      payload,
      bindingMismatch,
    } = normalizePermissionResult(result, {
      turnId: pendingApproval.turnId,
      adapterId: pendingApproval.adapterId,
    });
    if (!payload) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        'official continuation result could not be normalized',
      );
    }
    if (bindingMismatch) {
      return failure(
        'effect_unknown',
        'effect_unknown',
        `permission result payload belongs to another ${bindingMismatch}`,
      );
    }
    return success('resumed', {
      decision: pendingApproval.decision,
      outcome: ['wait', 'propose', 'fail'].includes(payload.outcome)
        ? payload.outcome
        : 'propose',
      body: clone(payload.body ?? null),
      waitingOn: clone(payload.waitingOn || []),
      evidence: {
        source: 'readEvents',
        events: clone(events),
        acknowledgement: clone(exactAcknowledgement),
      },
      termination: clone(termination),
      cursor: recoveryCursor(read, events, cursor),
    });
  }

  observeTurnCallRef(adapter, turn, { runId, participantId } = {}) {
    const turnId = turn?.turnId || null;
    if (!turnId) {
      return {
        ok: false,
        status: 'unknown',
        callRef: null,
        message: 'turnId is required before an adapter call can be bound',
      };
    }
    const key = `${runId}\0${participantId}`;
    const sessionTurn = this.liveSessions.get(key)?.activeTurn || null;
    const rememberedTurn = this.liveTurns.get(key) || null;
    const liveTurn = [sessionTurn, rememberedTurn].find((candidate) => (
      candidate
      && candidate.turnId === turnId
      && (
        !adapter?.adapterId
        || candidate.adapterId === undefined
        || candidate.adapterId === adapter.adapterId
      )
    )) || null;
    const persistedCallRef = callRefOf(turn);
    const observedLiveCallRef = callRefOf(liveTurn);
    if (
      persistedCallRef
      && observedLiveCallRef
      && persistedCallRef !== observedLiveCallRef
    ) {
      return {
        ok: false,
        status: 'unknown',
        callRef: persistedCallRef,
        observedCallRef: observedLiveCallRef,
        turnId,
        message: 'trusted live turn does not match the persisted callRef',
      };
    }
    const callRef = persistedCallRef || observedLiveCallRef || null;
    if (!callRef) {
      return {
        ok: false,
        status: 'unknown',
        callRef: null,
        turnId,
        message: 'no persisted or trusted live callRef is available',
      };
    }
    if (liveTurn && !callRefOf(liveTurn)) {
      liveTurn.callRef = callRef;
    }
    return {
      ok: true,
      status: persistedCallRef ? 'persisted' : 'observed',
      callRef,
      turnId,
      liveTurn,
    };
  }

  async probeTurn(adapter, turn, { runId, participantId } = {}) {
    const observed = this.observeTurnCallRef(adapter, turn, {
      runId,
      participantId,
    });
    if (!observed.ok) return observed;
    const binding = {
      turnId: observed.turnId,
      callRef: observed.callRef,
    };
    const probeTurn = adapterOwnOperation(adapter, 'probeTurn');
    if (probeTurn) {
      return this.normalizeProbe(
        await probeTurn.call(adapter, observed.callRef),
        binding,
      );
    }
    const liveTurn = observed.liveTurn;
    const termination = terminationEvidenceOf(liveTurn);
    if (termination?.exited === true) {
      return {
        ok: true,
        status: 'terminated',
        callRef: observed.callRef,
        evidence: {
          turnId: observed.turnId,
          terminalStatus: liveTurn?.status || 'terminated',
          turn: sanitize(liveTurn),
        },
        termination: clone(termination),
      };
    }
    return {
      ok: false,
      status: 'unknown',
      callRef: observed.callRef,
      evidence: {
        turnId: observed.turnId,
        terminalStatus: liveTurn?.status || 'unknown',
        turn: sanitize(liveTurn),
      },
    };
  }

  normalizeProbe(receipt, binding = null) {
    const normalized = receiptLike(receipt)
      ? receipt
      : (receipt?.status ? { ...receipt, ok: true } : null);
    if (!normalized) return { status: 'unknown' };
    const actualCallRef = callRefOf(normalized);
    const actualTurnId = evidenceTurnIdOf(normalized);
    if (
      binding
      && (
        actualCallRef !== binding.callRef
        || actualTurnId !== binding.turnId
      )
    ) {
      return {
        status: 'unknown',
        code: 'probe_binding_mismatch',
        message: 'adapter probe evidence does not match the persisted turn and callRef',
        callRef: actualCallRef || binding.callRef || null,
        evidence: sanitize(normalized),
      };
    }
    const termination = terminationEvidenceOf(normalized);
    if (
      normalized.ok === true
      && normalized.status === 'isolated'
      && hasEvidenceValue(normalized.isolationEvidence)
    ) {
      return clone(normalized);
    }
    const actualEvidence = (
      termination?.exited === true
      || terminalStatus(terminalStatusOf(normalized))
    );
    if (
      normalized.ok === true
      && normalized.status === 'terminated'
      && actualEvidence
    ) {
      if (!termination && normalized.evidence !== undefined) {
        return {
          ...clone(normalized),
          evidence: sanitize(normalized.evidence),
        };
      }
      return clone(normalized);
    }
    if (
      normalized.ok === true
      && ['cancel_requested', 'cancelled', 'already_terminated'].includes(normalized.status)
      && normalized.termination?.exited === true
    ) {
      return {
        status: 'terminated',
        callRef: normalized.turn?.callRef || normalized.callRef || null,
        evidence: sanitize(normalized),
        termination: clone(normalized.termination),
      };
    }
    return {
      status: 'unknown',
      message: normalized.message || 'adapter turn state is unknown',
      evidence: sanitize(normalized),
    };
  }

  async cancelTurn(adapter, persistedTurn, {
    runId,
    participantId,
  } = {}) {
    const cancelTurn = adapterOwnOperation(adapter, 'cancelTurn');
    if (!cancelTurn) {
      return {
        status: 'unknown',
        message: 'adapter does not implement cancelTurn',
      };
    }
    const observed = this.observeTurnCallRef(adapter, persistedTurn, {
      runId,
      participantId,
    });
    if (!observed.ok) {
      return {
        status: 'unknown',
        message: observed.message,
        evidence: sanitize(observed),
        callRef: observed.callRef || null,
      };
    }
    const liveTurn = observed.liveTurn || {
      ...persistedTurn,
      callRef: observed.callRef,
    };
    if (!callRefOf(liveTurn)) liveTurn.callRef = observed.callRef;
    const binding = {
      turnId: observed.turnId,
      callRef: observed.callRef,
    };
    let cancellation;
    try {
      const receipt = await cancelTurn.call(adapter, liveTurn);
      const evidenceTurn = receipt?.turn || receipt?.details?.turn || null;
      if (evidenceTurn) {
        this.rememberLiveTurn(runId, participantId, evidenceTurn);
      }
      cancellation = this.normalizeCancel(receipt, binding);
    } catch (error) {
      cancellation = {
        status: 'unknown',
        message: error?.message || String(error),
        evidence: error?.evidence || null,
        callRef: error?.callRef || observed.callRef,
      };
    }
    if (['terminated', 'isolated'].includes(cancellation?.status)) {
      return cancellation;
    }
    const probed = await this.probeTurn(
      adapter,
      { ...persistedTurn, callRef: observed.callRef },
      { runId, participantId },
    );
    if (['terminated', 'isolated'].includes(probed?.status)) {
      return {
        ...probed,
        cancellation: sanitize(cancellation),
      };
    }
    return {
      ...cancellation,
      probe: sanitize(probed),
    };
  }

  normalizeCancel(receipt, binding = null) {
    const normalized = receiptLike(receipt)
      ? receipt
      : (receipt?.status ? { ...receipt, ok: true } : null);
    if (!normalized) {
      return failure('effect_unknown', 'effect_unknown', 'adapter cancellation has no receipt');
    }
    const actualCallRef = callRefOf(normalized);
    if (binding && actualCallRef !== binding.callRef) {
      return {
        status: 'unknown',
        code: 'cancel_binding_mismatch',
        message: 'adapter cancellation does not match the persisted callRef',
        callRef: actualCallRef || binding.callRef || null,
        evidence: sanitize(normalized),
      };
    }
    if (
      normalized.ok === true
      && normalized.status === 'isolated'
      && hasEvidenceValue(normalized.isolationEvidence)
    ) {
      return {
        ...clone(normalized),
        callRef: actualCallRef || binding?.callRef || null,
      };
    }
    const termination = terminationEvidenceOf(normalized);
    const terminated = (
      normalized.ok === true
      && ['cancel_requested', 'already_terminated', 'cancelled', 'terminated']
        .includes(normalized.status)
      && (
        termination?.exited === true
        || terminalStatus(terminalStatusOf(normalized))
      )
    );
    if (terminated) {
      return {
        status: 'terminated',
        evidence: sanitize(normalized),
        callRef: actualCallRef || binding?.callRef || null,
        termination: clone(normalized.termination || null),
      };
    }
    return {
      status: 'unknown',
      message: normalized.message || 'adapter cancellation did not prove termination',
      evidence: sanitize(normalized),
      callRef: actualCallRef || binding?.callRef || null,
    };
  }
}
