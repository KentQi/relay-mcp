import { randomUUID } from 'node:crypto';
import {
  COLLAB_ERROR_CODES,
  COLLAB_STATUSES,
  collabRequestDigest,
  candidateReview,
  isReviewRole,
  makeCollabReceipt,
  normalizeAdapterCapability,
  reviewRoleWarnings,
  validateCollabRequest,
  validateCollabRequestAuthorization,
} from './contract.mjs';
import {
  managedInitiatorFailureIdentity,
  managedInitiatorInput,
  nodesAwaitingAcceptance,
  normalizeInitiatorReply,
} from './managed-initiator.mjs';
import { CollabRuntime } from './runtime.mjs';
import { adapterOwnOperation } from './adapter-facade.mjs';
import {
  assertRootBindingCurrent,
  collabStoreInternals,
} from './store.mjs';
import { processStartTokenFor } from './platform.mjs';

const clone = (value) => structuredClone(value);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CANCEL_EFFECT_LEASE_MS = 30_000;
const DEFERRED_CONTINUATION_LEASE_MS = 30_000;

const processExists = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

const deferredContinuationClaimActive = async (claim, now) => {
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) return false;
  const leaseExpiresAt = Date.parse(claim.leaseExpiresAt || '');
  if (Number.isSafeInteger(claim.ownerPid) && claim.ownerPid > 0) {
    if (!processExists(claim.ownerPid)) return false;
    if (typeof claim.ownerStartToken === 'string' && claim.ownerStartToken) {
      let currentStartToken = undefined;
      try {
        currentStartToken = await processStartTokenFor(claim.ownerPid);
      } catch {
        currentStartToken = undefined;
      }
      if (typeof currentStartToken === 'string' && currentStartToken) {
        return currentStartToken === claim.ownerStartToken;
      }
    }
  }
  return Number.isFinite(leaseExpiresAt) && now < leaseExpiresAt;
};

const structuralJson = (value) => JSON.stringify(value ?? null);

const normalizeSchedulerLimits = (limits = {}) => {
  const normalized = {
    maxConcurrent: 4,
    maxTurns: 200,
    noProgressMs: 60_000,
    ...limits,
  };
  if (!Number.isSafeInteger(normalized.maxConcurrent) || normalized.maxConcurrent < 1) {
    throw new TypeError('maxConcurrent must be a positive safe integer');
  }
  if (!Number.isSafeInteger(normalized.maxTurns) || normalized.maxTurns < 1) {
    throw new TypeError('maxTurns must be a positive safe integer');
  }
  if (!Number.isFinite(normalized.noProgressMs) || normalized.noProgressMs < 0) {
    throw new TypeError('noProgressMs must be a finite non-negative number');
  }
  return normalized;
};

const rejected = (action, code, message, requestId = null) =>
  makeCollabReceipt({
    action,
    status: COLLAB_STATUSES.REJECTED,
    code,
    message,
    requestId,
  });

const completed = (action, requestId, details) =>
  makeCollabReceipt({
    action,
    status: COLLAB_STATUSES.COMPLETED,
    requestId,
    details,
  });

const effectUnknown = (action, requestId, message, details = null) =>
  makeCollabReceipt({
    action,
    status: COLLAB_STATUSES.EFFECT_UNKNOWN,
    code: 'effect_unknown',
    message,
    requestId,
    details,
  });

const cancelled = (action, requestId, message, details = null) =>
  makeCollabReceipt({
    action,
    status: COLLAB_STATUSES.CANCELLED,
    code: 'cancelled',
    message,
    requestId,
    details,
  });

const ensureSchedulerState = (run) => {
  run.participants = Array.isArray(run.participants) ? run.participants : [];
  run.nodes = Array.isArray(run.nodes) ? run.nodes : [];
  run.turns = Array.isArray(run.turns) ? run.turns : [];
  run.messages = Array.isArray(run.messages) ? run.messages : [];
  run.results = Array.isArray(run.results) ? run.results : [];
  run.candidates = Array.isArray(run.candidates) ? run.candidates : [];
  const scheduler = run.scheduler && typeof run.scheduler === 'object'
    ? run.scheduler
    : {};
  scheduler.sessionHandles = scheduler.sessionHandles || {};
  scheduler.workspaceHandles = scheduler.workspaceHandles || {};
  scheduler.executionSlots = scheduler.executionSlots || {};
  scheduler.dispatchIntents = scheduler.dispatchIntents || [];
  scheduler.authorizationIntents = scheduler.authorizationIntents || {};
  for (const intent of Object.values(scheduler.authorizationIntents)) {
    if (
      intent
      && typeof intent === 'object'
      && !Object.hasOwn(intent, 'acknowledgement')
    ) {
      intent.acknowledgement = null;
    }
  }
  scheduler.removedNodes = Array.isArray(scheduler.removedNodes)
    ? scheduler.removedNodes
    : [];
  scheduler.turnCounter = Number.isSafeInteger(scheduler.turnCounter)
    ? scheduler.turnCounter
    : 0;
  scheduler.blocked = scheduler.blocked || null;
  run.scheduler = scheduler;
  return scheduler;
};

const authorizationAcknowledgementOf = (...sources) => {
  for (const source of sources) {
    const acknowledgement = (
      source?.evidence?.acknowledgement
      || source?.acknowledgement
      || [...(Array.isArray(source?.evidence?.events) ? source.evidence.events : [])]
        .reverse()
        .find((event) => (
          event?.type === 'authorization_ack'
          || event?.type === 'authorization.ack'
        ))
      || [...(Array.isArray(source?.events) ? source.events : [])]
        .reverse()
        .find((event) => (
          event?.type === 'authorization_ack'
          || event?.type === 'authorization.ack'
        ))
    );
    if (acknowledgement) return acknowledgement;
  }
  return null;
};

const persistAuthorizationAcknowledgement = (intent, ...sources) => {
  const acknowledgement = authorizationAcknowledgementOf(...sources);
  if (intent && acknowledgement) {
    intent.acknowledgement = clone(acknowledgement);
  }
};

const participantOf = (run, participantId) =>
  (run.managedInitiator?.participant?.participantId === participantId
    ? run.managedInitiator.participant
    : null)
  || (run.participants || []).find((item) => item.participantId === participantId)
  || run.constraints?.participants?.find((item) => item.participantId === participantId)
  || null;

const cleanupParticipantSourcesOf = (run, participantId) => {
  const sources = [];
  const sourceLists = [
    ['run.participants', run.participants],
    ['run.constraints.participants', run.constraints?.participants],
    [
      'run.managedInitiator.participant',
      run.managedInitiator?.participant ? [run.managedInitiator.participant] : [],
    ],
  ];
  for (const [source, participants] of sourceLists) {
    for (const participant of Array.isArray(participants) ? participants : []) {
      if (participant?.participantId === participantId) {
        sources.push({ source, participant });
      }
    }
  }
  return sources;
};

const nodeOf = (run, nodeId) =>
  (run.managedInitiator?.node?.nodeId === nodeId ? run.managedInitiator.node : null)
  || (run.nodes || []).find((item) => item.nodeId === nodeId)
  || null;

const removedNodeRecordFor = (run, nodeId, nodeRevision = null) => {
  const scheduler = ensureSchedulerState(run);
  return scheduler.removedNodes.findLast((record) => (
    record?.nodeId === nodeId
    && (nodeRevision == null || record.nodeRevision === nodeRevision)
    && !record.resolution
  )) || null;
};

const recoveryContextFor = (run, nodeId, nodeRevision = null) => {
  const currentNode = nodeOf(run, nodeId);
  if (
    currentNode
    && (nodeRevision == null || currentNode.nodeRevision === nodeRevision)
  ) {
    return {
      node: currentNode,
      participant: participantOf(run, currentNode.participantId),
      removedRecord: null,
    };
  }
  const record = removedNodeRecordFor(run, nodeId, nodeRevision);
  return {
    node: record,
    participant: record?.participant || null,
    removedRecord: record,
  };
};

const sessionKeyOf = (participant) =>
  participant.sessionRef || participant.participantId;

const identityFor = (run, id) => {
  if (id === run.initiatorId) {
    return {
      kind: 'initiator',
      id,
      authenticated: true,
    };
  }
  const participant = participantOf(run, id);
  if (!participant) return null;
  return {
    kind: 'participant',
    id: participant.participantId,
    participantId: participant.participantId,
    adapterId: participant.adapterId,
    authenticated: true,
  };
};

const participantIdentityFor = (run, id) => {
  const participant = participantOf(run, id);
  if (!participant) return null;
  return {
    kind: 'participant',
    id: participant.participantId,
    participantId: participant.participantId,
    adapterId: participant.adapterId,
    authenticated: true,
  };
};

const participantIdOf = (identity) => identity?.participantId || identity?.id || null;

const blockedResult = (blocked) => ({
  status: 'blocked',
  blocked: clone(blocked),
  waitingOn: clone(blocked.waitingOn || []),
});

const isCloseInProgressPause = (result) => (
  result?.kind === 'failure'
  && result?.ok === false
  && result?.status === 'paused'
  && result?.code === 'close_in_progress'
  && result?.sideEffect !== 'unknown'
);

const contextFor = (state, identity) => ({
  trustedChannel: true,
  identity,
  capabilities: state.capabilities || state.run.capabilities || {},
  startGrant: state.startGrant || null,
  confirmation: state.confirmation || null,
  run: state.run,
  now: Date.now(),
});

const requestDigest = collabRequestDigest;

const messageForParticipant = (run, participantId) =>
  (run.messages || []).filter((message) => (
    message.recipient === participantId
    && !message.processedByTurn
  ));

const acceptedResultFor = (run, nodeId, nodeRevision = null) =>
  (run.results || []).find((result) => (
    result.nodeId === nodeId
    && result.status === 'accepted'
    && (nodeRevision == null || result.nodeRevision === nodeRevision)
  )) || null;

const terminalResultForTurn = (run, turn) =>
  (run.results || []).find((result) => (
    ['accepted', 'invalidated'].includes(result.status)
    && result.turnId === turn.turnId
    && result.nodeId === turn.nodeId
    && result.nodeRevision === turn.nodeRevision
  )) || null;

// A persisted terminal result proves the turn committed even when a later plan
// invalidated its projection. Reconcile the historical turn, never the current
// plan revision's node projection.
const reconcileCommittedTurnResults = (run, { turnId = null, nodeId = null } = {}) => {
  const scheduler = ensureSchedulerState(run);
  const repairedTurnIds = [];
  for (const turn of run.turns || []) {
    if (turnId && turn.turnId !== turnId) continue;
    if (nodeId && turn.nodeId !== nodeId) continue;
    const result = terminalResultForTurn(run, turn);
    if (!result) continue;
    const node = nodeOf(run, turn.nodeId);
    if (
      turn.status !== 'completed'
      || result.resultId !== turn.resultId
    ) {
      turn.status = 'completed';
      turn.resultId = result.resultId;
      turn.finishedAt = turn.finishedAt || new Date().toISOString();
      releaseTurnSlot(run, turn);
      repairedTurnIds.push(turn.turnId);
    }
    if (
      result.status === 'accepted'
      && node
      && node.nodeRevision === turn.nodeRevision
      && node.status !== 'completed'
    ) {
      node.status = 'completed';
      node.wait = null;
      node.wakePending = false;
    }
  }

  const acceptedByRevision = new Map();
  for (const result of run.results || []) {
    if (result.status !== 'accepted') continue;
    const key = `${result.nodeId}\0${result.nodeRevision}`;
    const accepted = acceptedByRevision.get(key);
    if (!accepted) {
      acceptedByRevision.set(key, result);
      continue;
    }
    result.status = 'invalidated';
    result.invalidatedAt = new Date().toISOString();
    result.invalidatedReason = 'duplicate accepted result reconciled by turn identity';
  }

  if (repairedTurnIds.length > 0) scheduler.noProgressSince = null;
  const unresolvedUnknown = (run.turns || []).some((turn) => (
    ['effect_unknown', 'cancelling'].includes(turn.status)
  ));
  if (
    scheduler.blocked?.code === 'effect_unknown'
    && !unresolvedUnknown
  ) {
    clearBlocked(run);
  }
  return repairedTurnIds;
};

const appendInbox = (state, item) => {
  state.sequence = (state.sequence || 0) + 1;
  const message = {
    messageId: `msg-${randomUUID()}`,
    seq: state.sequence,
    createdAt: new Date().toISOString(),
    processedByTurn: null,
    ...item,
  };
  state.run.messages.push(message);
  return message;
};

const releaseTurnSlot = (run, turn) => {
  const scheduler = ensureSchedulerState(run);
  if (turn?.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
};

const pendingApprovalsForTurn = (run, turnId) =>
  Object.values(run.pendingApprovals || {}).filter((approval) => (
    approval.turnId === turnId
    && approval.status === 'pending'
  ));

const visiblePermissionRequests = (turn, additions, pendingApprovals) => {
  const pendingIds = new Set(
    pendingApprovals.map((approval) => approval.officialRequestId),
  );
  const visible = new Map();
  for (const request of [...(turn?.permissionRequests || []), ...(additions || [])]) {
    const officialRequestId = request?.officialRequestId;
    if (officialRequestId && pendingIds.has(officialRequestId) && !visible.has(officialRequestId)) {
      visible.set(officialRequestId, clone(request));
    }
  }
  return [...visible.values()];
};

const cancellationCommitted = (state, turn = null, node = null) => (
  state?.cancelled === true
  || state?.run?.status === COLLAB_STATUSES.CANCELLED
  || turn?.status === COLLAB_STATUSES.CANCELLED
  || node?.status === COLLAB_STATUSES.CANCELLED
);

const cancellationRequested = (state, turn = null, node = null) => (
  state?.cancelling === true
  || state?.run?.status === 'cancelling'
  || turn?.status === 'cancelling'
  || node?.status === 'cancelling'
);

const canObserveDecision = (state, intent, digest) => {
  if (!intent || intent.requestDigest !== digest) return false;
  const pending = state.run.pendingApprovals?.[intent.approvalId];
  const turn = state.run.turns.find((item) => item.turnId === intent.turnId);
  const node = nodeOf(state.run, intent.nodeId);
  return turn && node
    && pending?.turnId === intent.turnId
    && ['pending', 'effect_unknown'].includes(pending.status)
    && ['dispatching', 'effect_unknown', 'decision_delivered'].includes(intent.status)
    && !cancellationCommitted(state, turn, node)
    && !cancellationRequested(state, turn, node);
};

const TERMINAL_STATUSES = new Set([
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

const terminalStatusValue = (value, fallback = null) => {
  const normalized = String(value || fallback || '').trim().toLowerCase();
  return TERMINAL_STATUSES.has(normalized) ? normalized : null;
};

const evidenceIdentifier = (...values) => (
  values.find((value) => typeof value === 'string' && value.trim() !== '') || null
);

const terminationProofCore = (proof) => ({
  version: proof.version,
  runId: proof.runId,
  turnId: proof.turnId,
  callRef: proof.callRef,
  dispatchId: proof.dispatchId,
  effectGeneration: proof.effectGeneration,
  status: proof.status,
  reason: proof.reason,
  terminal: proof.terminal,
  termination: proof.termination,
  isolation: proof.isolation,
});

const buildTerminationProof = (probe, {
  runId,
  turnId,
  turn = null,
  dispatchIntent = null,
  cancelEffect = null,
  adapterId = null,
  trustedTurnBinding = false,
}) => {
  if (
    !probe
    || !['terminated', 'isolated'].includes(probe.status)
    || probe.callRef == null
    || probe.callRef !== String(probe.callRef)
    || probe.callRef.trim() === ''
  ) {
    return null;
  }
  const evidenceTurnId = probe?.evidence?.turnId
    ?? probe?.evidence?.turn?.turnId
    ?? probe?.turnId
    ?? null;
  if (
    evidenceTurnId !== null
    && evidenceTurnId !== turnId
  ) {
    return null;
  }
  if (evidenceTurnId === null && !trustedTurnBinding) return null;
  const expectedCallRef = (
    turn?.callRef
    || cancelEffect?.callRef
    || dispatchIntent?.callRef
    || null
  );
  if (expectedCallRef != null && probe.callRef !== expectedCallRef) return null;
  if (
    dispatchIntent?.callRef != null
    && dispatchIntent.callRef !== probe.callRef
  ) {
    return null;
  }
  if (
    turn?.dispatchId
    && dispatchIntent?.dispatchId
    && turn.dispatchId !== dispatchIntent.dispatchId
  ) {
    return null;
  }
  if (
    cancelEffect?.callRef != null
    && cancelEffect.callRef !== probe.callRef
  ) {
    return null;
  }
  const termination = clone(
    probe.termination
      ?? probe.evidence?.termination
      ?? null,
  );
  const isolation = clone(
    probe.isolationEvidence
      ?? probe.evidence?.isolationEvidence
      ?? probe.isolation
      ?? null,
  );
  const evidenceStatus = terminalStatusValue(
    probe.evidence?.terminalStatus
      ?? probe.terminalStatus
      ?? termination?.terminalStatus
      ?? isolation?.terminalStatus,
  );
  let terminal = null;
  let strictTermination = null;
  let strictIsolation = null;
  if (probe.status === 'terminated') {
    if (!termination || termination.exited !== true) return null;
    const terminationStatus = terminalStatusValue(
      termination.terminalStatus,
      evidenceStatus || 'terminated',
    );
    if (!terminationStatus || (evidenceStatus && terminationStatus !== evidenceStatus)) {
      return null;
    }
    const processIdentifier = evidenceIdentifier(
      termination.processIdentifier,
      termination.processId,
      termination.pid == null ? null : String(termination.pid),
      probe.evidence?.processIdentifier,
    );
    const declaredSource = termination.source
      ?? probe.evidence?.terminalSource
      ?? probe.terminalSource;
    const source = ['provider', 'process'].includes(declaredSource)
      ? declaredSource
      : processIdentifier
        ? 'process'
        : 'provider';
    const identifier = source === 'process'
      ? evidenceIdentifier(
          processIdentifier,
          termination.sourceIdentifier,
          termination.identifier,
          probe.evidence?.terminalIdentifier,
          probe.terminalIdentifier,
          adapterId && probe.callRef ? `${adapterId}:${probe.callRef}` : null,
        )
      : evidenceIdentifier(
          termination.sourceIdentifier,
          termination.identifier,
          probe.evidence?.terminalIdentifier,
          probe.terminalIdentifier,
          adapterId && probe.callRef ? `${adapterId}:${probe.callRef}` : null,
        );
    if (!identifier) return null;
    terminal = {
      version: 1,
      source,
      identifier,
      terminalStatus: terminationStatus,
    };
    strictTermination = {
      version: 1,
      exited: true,
      source,
      terminalStatus: terminationStatus,
      ...(processIdentifier ? { processIdentifier } : {}),
      reason: typeof termination.reason === 'string' && termination.reason.trim()
        ? termination.reason.trim()
        : null,
    };
  } else {
    if (!isolation || typeof isolation !== 'object' || Array.isArray(isolation)) {
      return null;
    }
    const isolationStatus = terminalStatusValue(
      isolation.terminalStatus,
      evidenceStatus || 'interrupted',
    );
    if (!isolationStatus || (evidenceStatus && isolationStatus !== evidenceStatus)) {
      return null;
    }
    const source = isolation.source === 'process' ? 'process' : 'provider';
    const identifier = evidenceIdentifier(
      isolation.isolationIdentifier,
      isolation.identifier,
      isolation.evidenceRef,
      probe.evidence?.isolationIdentifier,
      adapterId && probe.callRef ? `${adapterId}:${probe.callRef}:isolated` : null,
    );
    if (!identifier) return null;
    terminal = {
      version: 1,
      source,
      identifier,
      terminalStatus: isolationStatus,
    };
    strictIsolation = {
      version: 1,
      isolated: true,
      source,
      terminalStatus: isolationStatus,
      isolationIdentifier: identifier,
      reason: typeof isolation.reason === 'string' && isolation.reason.trim()
        ? isolation.reason.trim()
        : null,
    };
  }
  const reason = String(
    probe.reason
      || probe.message
      || termination?.reason
      || isolation?.reason
      || `${probe.status} verified`,
  ).trim();
  if (!reason) return null;
  const core = {
    version: 2,
    runId,
    turnId,
    callRef: probe.callRef,
    dispatchId: turn?.dispatchId || dispatchIntent?.dispatchId || null,
    effectGeneration: cancelEffect?.generation || null,
    status: probe.status,
    reason,
    terminal,
    termination: strictTermination,
    isolation: strictIsolation,
  };
  return {
    ...core,
    digest: collabStoreInternals.digestOf(core),
  };
};

const hasOnlyObjectKeys = (value, {
  required,
  optional = [],
}) => (
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && required.every((key) => Object.hasOwn(value, key))
  && Object.keys(value).every((key) => (
    required.includes(key) || optional.includes(key)
  ))
);

const validTerminationProof = (proof, {
  runId,
  turnId,
  turn = null,
  dispatchIntent = null,
  cancelEffect = null,
}) => {
  if (
    !proof
    || typeof proof !== 'object'
    || Array.isArray(proof)
    || proof.version !== 2
    || proof.runId !== runId
    || proof.turnId !== turnId
    || proof.callRef == null
    || proof.callRef !== String(proof.callRef)
    || proof.callRef.trim() === ''
    || !['terminated', 'isolated'].includes(proof.status)
    || typeof proof.reason !== 'string'
    || proof.reason.trim() === ''
    || !['terminated', 'isolated'].includes(proof.status)
    || !hasOnlyObjectKeys(proof, {
      required: [
        'version',
        'runId',
        'turnId',
        'callRef',
        'dispatchId',
        'effectGeneration',
        'status',
        'reason',
        'terminal',
        'termination',
        'isolation',
        'digest',
      ],
    })
    || (
      proof.dispatchId != null
      && typeof proof.dispatchId !== 'string'
    )
    || (
      proof.effectGeneration != null
      && (typeof proof.effectGeneration !== 'string' || proof.effectGeneration.trim() === '')
    )
    || !proof.terminal
    || !hasOnlyObjectKeys(proof.terminal, {
      required: ['version', 'source', 'identifier', 'terminalStatus'],
    })
    || proof.terminal.version !== 1
    || !['provider', 'process'].includes(proof.terminal.source)
    || typeof proof.terminal.identifier !== 'string'
    || proof.terminal.identifier.trim() === ''
    || !TERMINAL_STATUSES.has(proof.terminal.terminalStatus)
  ) {
    return false;
  }
  if (turn) {
    if (proof.callRef !== turn.callRef) return false;
    const expectedDispatchId = turn.dispatchId || dispatchIntent?.dispatchId || null;
    if (proof.dispatchId !== expectedDispatchId) return false;
    const expectedEffectGeneration = cancelEffect?.generation || null;
    if (proof.effectGeneration !== expectedEffectGeneration) return false;
    if (
      turn.dispatchId
      && (
        !dispatchIntent
        || dispatchIntent.dispatchId !== turn.dispatchId
        || dispatchIntent.callRef !== proof.callRef
      )
    ) {
      return false;
    }
    if (dispatchIntent?.callRef != null && dispatchIntent.callRef !== proof.callRef) {
      return false;
    }
    if (
      cancelEffect
      && (
        cancelEffect.callRef !== proof.callRef
        || cancelEffect.generation !== proof.effectGeneration
      )
    ) {
      return false;
    }
  }
  if (proof.status === 'terminated') {
    if (
      !proof.termination
      || !hasOnlyObjectKeys(proof.termination, {
        required: [
          'version',
          'exited',
          'source',
          'terminalStatus',
          'reason',
        ],
        optional: ['processIdentifier'],
      })
      || proof.termination.version !== 1
      || proof.termination.exited !== true
      || proof.termination.source !== proof.terminal.source
      || proof.termination.terminalStatus !== proof.terminal.terminalStatus
      || !['provider', 'process'].includes(proof.termination.source)
      || proof.isolation !== null
      || (
        proof.terminal.source === 'process'
        && proof.termination.processIdentifier != null
        && proof.terminal.identifier !== proof.termination.processIdentifier
      )
    ) {
      return false;
    }
  } else if (
    !proof.isolation
    || !hasOnlyObjectKeys(proof.isolation, {
      required: [
        'version',
        'isolated',
        'source',
        'terminalStatus',
        'isolationIdentifier',
        'reason',
      ],
    })
    || proof.isolation.version !== 1
    || proof.isolation.isolated !== true
    || proof.isolation.source !== proof.terminal.source
    || proof.isolation.terminalStatus !== proof.terminal.terminalStatus
    || !['provider', 'process'].includes(proof.isolation.source)
    || typeof proof.isolation.isolationIdentifier !== 'string'
    || proof.isolation.isolationIdentifier.trim() === ''
    || proof.terminal.identifier !== proof.isolation.isolationIdentifier
    || proof.termination !== null
  ) {
    return false;
  }
  return proof.digest === collabStoreInternals.digestOf(terminationProofCore(proof));
};

const planCancellationRequested = (state) => (
  cancellationRequested(state)
  || (state?.run?.turns || []).some((turn) => turn.status === 'cancelling')
  || (state?.run?.nodes || []).some((node) => node.status === 'cancelling')
);

const turnInputsCompatibleWithPlan = (run, turn) => (
  turn?.inputSnapshot?.planRevision === run?.planRevision
  || turn?.compatiblePlanRevision === run?.planRevision
);

const nonEmptyString = (value) => (
  typeof value === 'string' && value.trim() !== ''
);

const bindTurnCallRef = (run, turn, candidateCallRef = null) => {
  if (!turn) {
    return {
      ok: false,
      code: 'stale_turn',
      message: 'turn is no longer present',
      callRef: null,
    };
  }
  const scheduler = ensureSchedulerState(run);
  const intent = (scheduler.dispatchIntents || []).find((item) => (
    item?.turnId === turn.turnId
    && (!turn.dispatchId || !item.dispatchId || item.dispatchId === turn.dispatchId)
  )) || null;
  if (
    turn.dispatchId
    && intent?.dispatchId
    && turn.dispatchId !== intent.dispatchId
  ) {
    return {
      ok: false,
      code: 'stale_turn',
      message: 'turn and dispatch intent generation do not match',
      callRef: turn.callRef || intent.callRef || null,
    };
  }
  const turnCallRef = nonEmptyString(turn.callRef) ? turn.callRef : null;
  const intentCallRef = nonEmptyString(intent?.callRef) ? intent.callRef : null;
  const candidate = nonEmptyString(candidateCallRef) ? candidateCallRef : null;
  const known = [...new Set([turnCallRef, intentCallRef, candidate].filter(Boolean))];
  if (known.length > 1) {
    return {
      ok: false,
      code: 'stale_turn',
      message: 'turn callRef evidence belongs to another dispatch',
      callRef: turnCallRef || intentCallRef || null,
    };
  }
  const callRef = known[0] || null;
  if (!turnCallRef && callRef) {
    turn.callRef = callRef;
    turn.callRefBoundAt = new Date().toISOString();
  }
  if (intent && !intentCallRef && callRef) intent.callRef = callRef;
  return {
    ok: true,
    callRef: callRef || null,
    intent,
    newlyBound: Boolean(callRef && !turnCallRef),
  };
};

const cancelIntentForTurn = (scheduler, runId, turnId) => (
  Object.values(scheduler?.cancelIntents || {}).find((intent) => (
    intent?.target?.runId === runId
    && Array.isArray(intent.target.turnIds)
    && intent.target.turnIds.includes(turnId)
  )) || null
);

const dispatchIntentForTurn = (run, turn) => {
  const scheduler = ensureSchedulerState(run);
  return (scheduler.dispatchIntents || []).find((intent) => (
    intent?.turnId === turn?.turnId
    && (
      !turn?.dispatchId
      || !intent.dispatchId
      || intent.dispatchId === turn.dispatchId
    )
  )) || null;
};

const terminationProofContextFor = (state, turn) => {
  const scheduler = ensureSchedulerState(state.run);
  const intent = cancelIntentForTurn(scheduler, state.run.runId, turn.turnId);
  return {
    turn,
    dispatchIntent: dispatchIntentForTurn(state.run, turn),
    cancelEffect: turn.cancelEffect?.generation
      ? turn.cancelEffect
      : intent?.cancelEffects?.[turn.turnId] || null,
  };
};

const validCancelEffect = (effect, { turnId, callRef }) => (
  effect
  && typeof effect === 'object'
  && !Array.isArray(effect)
  && effect.version === 1
  && nonEmptyString(effect.owner)
  && nonEmptyString(effect.generation)
  && effect.turnId === turnId
  && effect.callRef === callRef
  && ['in_flight', 'unknown', 'manual_resolved', 'completed'].includes(effect.status)
  && Number.isFinite(Date.parse(effect.acquiredAt))
  && Number.isFinite(Date.parse(effect.leaseExpiresAt))
);

const sameCancelEffectAttempt = (left, right, { turnId, callRef }) => (
  validCancelEffect(left, { turnId, callRef })
  && validCancelEffect(right, { turnId, callRef })
  && left.owner === right.owner
  && left.generation === right.generation
);

const siblingContinuationConflict = ({
  state,
  run,
  scheduler,
  turn,
  node,
  currentPending,
  intent,
  normalized,
  authorized,
  siblings,
  now,
}) => {
  const receipt = effectUnknown(
    'authorize',
    normalized.requestId,
    'provider returned a terminal continuation while another approval for the same turn was pending',
    {
      approvalId: normalized.approvalId,
      turnId: turn.turnId,
      siblingApprovalIds: siblings.map((approval) => approval.approvalId),
    },
  );
  const decidedAt = new Date(now()).toISOString();
  intent.status = 'effect_unknown';
  intent.receipt = clone(receipt);
  intent.unknownReason = receipt.error.message;
  intent.failedAt = decidedAt;
  intent.continuation = clone(authorized.evidence || null);
  persistAuthorizationAcknowledgement(intent, authorized);
  intent.eventCursor = currentPending.providerEventSeq ?? 0;
  currentPending.status = 'consumed';
  currentPending.authorizationStatus = 'effect_unknown';
  currentPending.usedAt = decidedAt;
  run.approvals = {
    ...(run.approvals || {}),
    [normalized.approvalId]: {
      approvalId: normalized.approvalId,
      decision: normalized.decision,
      decidedAt,
      turnId: turn.turnId,
      nodeId: node.nodeId,
      userId: currentPending.userId,
      officialRequestId: currentPending.officialRequestId,
      actionDigest: currentPending.actionDigest,
      grantVersion: currentPending.grantVersion,
      expiresAt: currentPending.expiresAt,
      usedAt: decidedAt,
      status: 'effect_unknown',
      conflictingApprovalIds: siblings.map((approval) => approval.approvalId),
      continuation: clone(authorized.evidence || null),
      termination: clone(authorized.termination || null),
    },
  };
  // The terminal continuation proves this request finished. Surviving sibling
  // records stay pending until their own official evidence is consumed.
  turn.status = 'effect_unknown';
  turn.unknownReason = receipt.error.message;
  turn.permissionStatus = 'effect_unknown';
  turn.permissionRequests = visiblePermissionRequests(turn, [], siblings);
  turn.permissionEvidence = clone(authorized.evidence || null);
  turn.permissionTermination = clone(authorized.termination || null);
  releaseTurnSlot(run, turn);
  node.status = 'effect_unknown';
  node.wait = null;
  const blocked = setBlocked(
    run,
    'effect_unknown',
    receipt.error.message,
    {
      continueCondition: 'resume after reviewing the conflicting terminal continuation and pending sibling approvals',
      now: now(),
    },
  );
  scheduler.blocked = clone(blocked);
  return {
    state,
    events: [{
      type: 'authorization_effect_unknown_sibling_conflict',
      approvalId: normalized.approvalId,
      turnId: turn.turnId,
      siblingApprovalIds: siblings.map((approval) => approval.approvalId),
    }],
    receipt,
  };
};

const setBlocked = (run, code, message, {
  waitingOn = [],
  continueCondition = '',
  failureCode = null,
  now = Date.now(),
} = {}) => {
  const scheduler = ensureSchedulerState(run);
  if (!scheduler.blocked || scheduler.blocked.code !== code) {
    scheduler.blocked = {
      code,
      message,
      waitingOn: [...waitingOn].sort(),
      continueCondition,
      ...(failureCode ? { failureCode } : {}),
      since: new Date(now).toISOString(),
    };
  }
  run.status = 'blocked';
  run.blocked = clone(scheduler.blocked);
  return run.blocked;
};

const clearBlocked = (run) => {
  const scheduler = ensureSchedulerState(run);
  scheduler.blocked = null;
  run.blocked = null;
  if (run.status === 'blocked') run.status = 'active';
};

const allNodesComplete = (run) =>
  (run.nodes || []).length > 0
  && run.nodes.every((node) => node.status === 'completed');

const writesTaskTree = (run, node) =>
  run.mode === 'worktree' && (node?.writeScope?.length || 0) > 0;

const awaitingRelayAcceptance = (state) => {
  const run = state?.run;
  const candidate = (run?.candidates || []).find(
    (item) => item.candidateId === run?.currentCandidateId,
  );
  return !!(
    candidate
    && ['frozen', 'confirmed'].includes(candidate.status)
    && state?.finalize?.status !== 'completed'
  );
};

const waitingNodes = (run) =>
  (run.nodes || []).filter((node) => node.status === 'waiting');

const enqueueMessage = (state, request, sender, now, turnId = null) => {
  const run = state.run;
  const scheduler = ensureSchedulerState(run);
  const waiting = waitingNodes(run).filter((node) => node.participantId === request.to);
  for (const node of waiting) {
    node.wakePending = true;
    node.status = 'pending';
    node.wait = null;
  }
  if (waiting.length) {
    clearBlocked(run);
    run.status = 'active';
    scheduler.noProgressSince = new Date(now).toISOString();
  }
  const message = appendInbox(state, {
    kind: 'message',
    sender,
    recipient: request.to,
    body: request.body,
    inReplyTo: request.inReplyTo || null,
    ...(turnId ? { sentFromTurn: turnId } : {}),
  });
  scheduler.lastRelevantWakeSeq = message.seq;
  return message;
};

const workerMessage = (state, identity, turn, value) => {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || Object.keys(value).some((key) => !['to', 'body', 'inReplyTo'].includes(key))
    || typeof value.body !== 'string'
    || Buffer.byteLength(value.body, 'utf8') > 8192
    || value.to === turn.participantId
    || (value.inReplyTo && !turn.inputSnapshot.messageIds.includes(value.inReplyTo))
  ) {
    return rejected('send', COLLAB_ERROR_CODES.INVALID_REQUEST,
      'use a distinct run recipient and an optional reply target from this turn');
  }
  return validateCollabRequest({
    ...value,
    root: state.run.controlRoot,
    runId: state.run.runId,
    action: 'send',
    requestId: `turn-send-${turn.turnId}`,
  }, contextFor(state, identity));
};

const isDependencySatisfied = (run, node, dependencyId) => {
  const dependency = nodeOf(run, dependencyId);
  return dependency?.status === 'completed'
    && !!acceptedResultFor(run, dependencyId, dependency.nodeRevision);
};

const isNodeReady = (run, node) => {
  if (!['pending', 'waiting'].includes(node.status)) return false;
  if (node.status === 'waiting' && messageForParticipant(run, node.participantId).length === 0) {
    return false;
  }
  const references = new Set([...(node.dependsOn || []), ...(node.inputRefs || [])]);
  for (const dependencyId of references) {
    if (!isDependencySatisfied(run, node, dependencyId)) return false;
  }
  return (node.grantVersion || 1) <= (run.grantVersion || 1);
};

const inputSnapshotFor = (run, node, messages) => {
  const dependencies = [...new Set([...(node.dependsOn || []), ...(node.inputRefs || [])])];
  return {
    planRevision: run.planRevision,
    nodeRevision: node.nodeRevision,
    grantVersion: node.grantVersion,
    dependencyVersions: dependencies.map((dependencyId) => {
      const dependency = nodeOf(run, dependencyId);
      const result = acceptedResultFor(run, dependencyId, dependency?.nodeRevision);
      return {
        nodeId: dependencyId,
        nodeRevision: dependency?.nodeRevision || 0,
        resultId: result?.resultId || null,
        artifact: inputArtifactFor(result),
      };
    }),
    messageIds: messages.map((message) => message.messageId),
  };
};

// A downstream node may only read the exact capture that Relay accepted. The
// same reference is recorded in the turn's input snapshot and handed to the
// adapter, so both stay byte-identical.
const inputArtifactFor = (result) => (result?.artifactId
  ? { artifactId: result.artifactId, digest: result.artifactDigest, turnId: result.turnId }
  : null);

const authorizedInputsFor = (run, node, messages) => {
  const dependencies = [...new Set([...(node.dependsOn || []), ...(node.inputRefs || [])])];
  return {
    results: dependencies.map((dependencyId) => {
      const dependency = nodeOf(run, dependencyId);
      const result = acceptedResultFor(run, dependencyId, dependency?.nodeRevision);
      return {
        nodeId: dependencyId,
        nodeRevision: dependency?.nodeRevision || 0,
        resultId: result?.resultId || null,
        body: result?.body ?? null,
        artifact: inputArtifactFor(result),
      };
    }),
    messages: messages.map((message) => ({
      messageId: message.messageId,
      sender: message.sender,
      body: message.body,
    })),
  };
};

const nodeComparable = (node) => ({
  participantId: node.participantId,
  grantVersion: node.grantVersion,
  role: node.role || null,
  title: node.title || null,
  acceptance: node.acceptance || null,
  dependsOn: [...(node.dependsOn || [])].sort(),
  inputRefs: [...(node.inputRefs || [])].sort(),
  writeScope: [...(node.writeScope || [])].sort(),
  model: node.model || null,
  effort: node.effort || null,
});

const descendantsOf = (nodes, roots) => {
  const downstream = new Map(nodes.map((node) => [node.nodeId, []]));
  for (const node of nodes) {
    const references = new Set([...(node.dependsOn || []), ...(node.inputRefs || [])]);
    for (const dependency of references) {
      downstream.get(dependency)?.push(node.nodeId);
    }
  }
  const affected = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (affected.has(nodeId)) continue;
    affected.add(nodeId);
    queue.push(...(downstream.get(nodeId) || []));
  }
  return affected;
};

const projectInboxMessage = (run, message) => {
  const projected = clone(message);
  if (projected.kind !== 'turn_result') return projected;
  if (!projected.resultId) return projected;
  const current = (run.results || []).find(
    (result) => result.resultId === projected.resultId,
  );
  projected.result = current ? clone(current) : null;
  return projected;
};

export class CollabScheduler {
  constructor({
    store,
    adapters = {},
    limits = {},
    now = () => Date.now(),
    authorizeDispatch = null,
    onResultAccepted = null,
    runtime = null,
    worktreeManager = null,
    invokeInitiatorAction = null,
    cleanupTimeoutMs = 5_000,
    cleanupLeaseMs = null,
  } = {}) {
    if (!store) throw new TypeError('CollabScheduler requires a durable CollabStore transaction interface');
    if (!Number.isSafeInteger(cleanupTimeoutMs) || cleanupTimeoutMs <= 0) {
      throw new TypeError('cleanupTimeoutMs must be a positive safe integer');
    }
    if (
      cleanupLeaseMs !== null
      && (!Number.isSafeInteger(cleanupLeaseMs) || cleanupLeaseMs <= 0)
    ) {
      throw new TypeError('cleanupLeaseMs must be a positive safe integer');
    }
    this.store = store;
    this.adapters = adapters instanceof Map ? Object.fromEntries(adapters) : adapters;
    this.limits = normalizeSchedulerLimits(limits);
    this.now = now;
    this.authorizeDispatch = authorizeDispatch;
    this.invokeInitiatorAction = invokeInitiatorAction;
    this.worktreeManager = worktreeManager || runtime?.worktreeManager || null;
    this.onResultAccepted = onResultAccepted;
    this.cleanupTimeoutMs = cleanupTimeoutMs;
    this.cleanupLeaseMs = cleanupLeaseMs ?? Math.max(1_000, cleanupTimeoutMs * 2);
    this.runtime = runtime || new CollabRuntime({
      controlRoot: store.controlRoot || null,
      worktreeManager: this.worktreeManager,
      now,
      },
    );
    this.runnerId = `scheduler-${randomUUID()}`;
    this.effectUnknownPending = new Set();
    this.runChains = new Map();
    this.authorizationChains = new Map();
  }

  hasValidTerminationProof(proof, options) {
    return validTerminationProof(proof, options);
  }

  terminationProofContext(state, turnId) {
    const turn = state?.run?.turns?.find((item) => item.turnId === turnId) || null;
    if (!turn) return null;
    return terminationProofContextFor(state, turn);
  }

  async status(runId) {
    const recovered = await this.store.recover(runId);
    ensureSchedulerState(recovered.state.run);
    return {
      run: clone(recovered.state.run),
      confirmation: clone(recovered.state.confirmation || null),
      finalize: clone(recovered.state.finalize || null),
      boundary: clone(recovered.boundary),
      eventSeq: recovered.boundary.seq,
    };
  }

  async plan(request, { identity: suppliedIdentity = null } = {}) {
    const action = request.action || 'plan';
    let recovered = await this.store.recover(request.runId);
    const identity = suppliedIdentity || identityFor(
      recovered.state.run,
      recovered.state.run.initiatorId,
    );
    const context = contextFor(recovered.state, identity);
    const authorized = validateCollabRequestAuthorization(request, context);
    if (authorized.status !== COLLAB_STATUSES.VALIDATED) return authorized;
    const authorizedRequest = authorized.details.request;
    const authorizedDigest = requestDigest(authorizedRequest);
    const committed = recovered.receipts.get(authorized.details.idempotencyKey);
    if (committed) {
      if (committed.requestDigest !== authorizedDigest) {
        return rejected(
          'plan',
          COLLAB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
          'plan idempotency key was reused with a different request',
          authorized.requestId,
        );
      }
      return clone(committed.receipt);
    }

    const validated = validateCollabRequest(request, context);
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    const idempotencyKey = validated.details.idempotencyKey;
    const replay = await this.store.readReceipt(request.runId, idempotencyKey);
    if (replay) return clone(replay);
    const adapterError = await this.#validatePlanAdapters(normalized);
    if (adapterError) {
      return rejected(
        'plan',
        adapterError.code,
        adapterError.message,
        normalized.requestId,
      );
    }
    return this.store.transact(
      request.runId,
      { idempotencyKey, requestDigest: requestDigest(normalized) },
      (state) => {
        const run = state.run;
        if (['publishing', 'published'].includes(state.finalize?.status)) {
          return {
            state,
            events: [],
            receipt: rejected(
              'plan',
              'finalize_in_progress',
              'the plan cannot change while finalization is publishing or published',
              normalized.requestId,
            ),
          };
        }
        if (cancellationCommitted(state) || planCancellationRequested(state)) {
          return {
            state,
            events: [],
            result: rejected(
              'plan',
              'run_cancelled',
              'a cancelled or cancelling run cannot accept a new plan',
              normalized.requestId,
            ),
          };
        }
        if (run.planRevision !== normalized.expectedPlanRevision) {
          return {
            state,
            events: [],
            receipt: rejected('plan', COLLAB_ERROR_CODES.VERSION_CONFLICT,
              'the plan revision changed before commit', normalized.requestId),
          };
        }
        const initiator = run.managedInitiator;
        if (
          initiator
          && (
            normalized.nodes.some((node) => (
              node.nodeId === initiator.node.nodeId || !node.title || !node.acceptance
            ))
            || normalized.participants.some((participant) => (
              participant.participantId === initiator.participant.participantId
            ))
          )
        ) {
          return {
            state,
            events: [],
            receipt: rejected('plan', COLLAB_ERROR_CODES.INVALID_REQUEST,
              'managed plans require a title and acceptance for each public node', normalized.requestId),
          };
        }
        const scheduler = ensureSchedulerState(run);
        const oldNodes = [...(run.nodes || [])];
        const newNodes = normalized.nodes;
        const oldById = new Map(oldNodes.map((node) => [node.nodeId, node]));
        const newById = new Map(newNodes.map((node) => [node.nodeId, node]));
        const nextPlanRevision = normalized.expectedPlanRevision + 1;
        const changed = new Set();
        for (const newNode of newNodes) {
          const oldNode = oldById.get(newNode.nodeId);
          if (
            !oldNode
            || newNode.nodeRevision > oldNode.nodeRevision
            || structuralJson(nodeComparable(oldNode)) !== structuralJson(nodeComparable(newNode))
          ) {
            changed.add(newNode.nodeId);
          }
        }
        for (const oldNode of oldNodes) {
          if (!newById.has(oldNode.nodeId)) changed.add(oldNode.nodeId);
        }
        const affected = descendantsOf([...oldNodes, ...newNodes], changed);
        const unresolvedStatuses = new Set([
          'active',
          'capturing',
          'cancelling',
          'effect_unknown',
          'permission_required',
        ]);
        for (const oldNode of oldNodes) {
          if (newById.has(oldNode.nodeId)) continue;
          const unresolvedTurns = (run.turns || []).filter((turn) => (
            turn.nodeId === oldNode.nodeId
            && unresolvedStatuses.has(turn.status)
          ));
          if (unresolvedTurns.length === 0) continue;
          const alreadyRecorded = scheduler.removedNodes.some((record) => (
            record?.nodeId === oldNode.nodeId
            && record.nodeRevision === oldNode.nodeRevision
            && !record.resolution
          ));
          if (alreadyRecorded) continue;
          scheduler.removedNodes.push({
            ...clone(oldNode),
            participant: clone(participantOf(run, oldNode.participantId)),
            removedAt: new Date(this.now()).toISOString(),
            removedReason: 'node removed while its turn remained unresolved',
            turnIds: unresolvedTurns.map((turn) => turn.turnId),
            turnStatuses: unresolvedTurns.map((turn) => turn.status),
          });
        }
        if (changed.size > 0) {
          for (const result of run.results || []) {
            if (affected.has(result.nodeId)) {
              result.status = 'invalidated';
              result.invalidatedAt = new Date(this.now()).toISOString();
              result.invalidatedReason = 'node revision or dependency changed';
            }
          }
          for (const candidate of run.candidates || []) {
            if (affected.has(candidate.nodeId || candidate.integrationNodeId)) {
              candidate.status = 'invalidated';
              candidate.invalidatedAt = new Date(this.now()).toISOString();
            }
          }
          const invalidCurrent = (run.candidates || []).find((candidate) => (
            candidate.candidateId === run.currentCandidateId
            && candidate.status === 'invalidated'
          ));
          if (invalidCurrent) run.currentCandidateId = null;
        }
        for (const turn of run.turns || []) {
          if (affected.has(turn.nodeId)) {
            if (turn.status === 'active') {
              turn.status = 'stale';
              if (turn.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
            }
          } else if (['active', 'capturing', 'permission_required'].includes(turn.status)) {
            turn.compatiblePlanRevision = nextPlanRevision;
          }
        }

        run.participants = normalized.participants;
        run.nodes = newNodes.map((newNode) => {
          const oldNode = oldById.get(newNode.nodeId);
          const invalidated = affected.has(newNode.nodeId);
          return {
            ...newNode,
            nodeRevision: Math.max(
              newNode.nodeRevision,
              (oldNode?.nodeRevision || 0) + (invalidated ? 1 : 0),
            ),
            status: invalidated || !oldNode ? 'pending' : (oldNode.status || 'pending'),
            attempt: invalidated || !oldNode ? 0 : (oldNode.attempt || 0),
            wait: invalidated || !oldNode ? null : (oldNode.wait || null),
            lastSeenSeq: invalidated || !oldNode ? 0 : (oldNode.lastSeenSeq || 0),
            wakePending: false,
          };
        });
        run.planRevision = nextPlanRevision;
        if (run.turns.some((turn) => turn.status === 'effect_unknown')) {
          const unresolved = scheduler.blocked?.code === 'effect_unknown'
            ? clone(scheduler.blocked)
            : setBlocked(
                run,
                'effect_unknown',
                'an unresolved turn requires termination or isolation evidence before redispatch',
                {
                  continueCondition: 'resume the removed or current turn after confirming termination or isolation',
                  now: this.now(),
                },
              );
          scheduler.blocked = clone(unresolved);
          run.status = 'blocked';
          run.blocked = clone(unresolved);
        } else {
          run.status = 'active';
          clearBlocked(run);
        }
        if (normalized.expectedPlanRevision > 0 || scheduler.noProgressSince) {
          scheduler.noProgressSince = new Date(this.now()).toISOString();
        }
        // The plan's roles are the effective ones: a constrained role must be
        // repeated unchanged and an open one is assigned here.
        const roleWarnings = reviewRoleWarnings(normalized.participants);
        return {
          state,
          events: [{
            type: 'plan_committed',
            planRevision: run.planRevision,
            changed: [...changed].sort(),
            affected: [...affected].sort(),
          }],
          receipt: completed('plan', normalized.requestId, {
            planRevision: run.planRevision,
            changedNodes: [...changed].sort(),
            invalidatedNodes: [...affected].sort(),
            ...(roleWarnings.length ? { reviewRoleWarnings: roleWarnings } : {}),
          }),
        };
      },
    );
  }

  async send(request, { from = null, identity: suppliedIdentity = null } = {}) {
    let recovered = await this.store.recover(request.runId);
    const senderId = suppliedIdentity?.id || from || recovered.state.run.initiatorId;
    const identity = suppliedIdentity || identityFor(recovered.state.run, senderId);
    if (!identity) {
      return rejected(
        'send',
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        `unknown send identity: ${senderId}`,
        request.requestId || null,
      );
    }
    const validated = validateCollabRequest(request, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    return this.store.transact(
      request.runId,
      {
        idempotencyKey: validated.details.idempotencyKey,
        requestDigest: requestDigest(normalized),
      },
      (state) => {
        const sender = identity.kind === 'participant' ? identity.participantId : identity.id;
        const message = enqueueMessage(state, normalized, sender, this.now());
        return {
          state,
          events: [{
            type: 'message_enqueued',
            messageId: message.messageId,
            recipient: message.recipient,
            seq: message.seq,
          }],
          receipt: completed('send', normalized.requestId, {
            messageId: message.messageId,
            seq: message.seq,
          }),
        };
      },
    );
  }

  async inbox(request, { from = null, identity: suppliedIdentity = null } = {}) {
    const recovered = await this.store.recover(request.runId);
    const identity = suppliedIdentity || identityFor(
      recovered.state.run,
      from || recovered.state.run.initiatorId,
    );
    if (!identity) {
      return rejected(
        'inbox',
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        `unknown inbox identity: ${from}`,
        null,
      );
    }
    const validated = validateCollabRequest(request, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    const parsedCursor = Number.parseInt(String(normalized.cursor ?? '0'), 10);
    const cursor = Number.isSafeInteger(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0;
    const limit = Number.isSafeInteger(normalized.limit) ? normalized.limit : 20;
    const available = (recovered.state.run.messages || [])
      .filter((message) => message.recipient === normalized.recipient && message.seq > cursor)
      .sort((left, right) => left.seq - right.seq);
    const items = available
      .slice(0, limit)
      .map((message) => projectInboxMessage(recovered.state.run, message));
    return completed('inbox', null, {
      items,
      nextCursor: String(items.length ? items.at(-1).seq : cursor),
      hasMore: available.length > items.length,
    });
  }

  async report(request, {
    adapterResult = null,
    identity: suppliedIdentity = null,
    sessionUpdate = null,
  } = {}) {
    let recovered = await this.store.recover(request.runId);
    const turn = (recovered.state.run.turns || []).find((item) => item.turnId === request.turnId);
    if (!turn) {
      return rejected(
        'report',
        COLLAB_ERROR_CODES.STALE_TURN,
        `report does not match the active turn for node ${request.nodeId}`,
        request.requestId || null,
      );
    }
    const identity = suppliedIdentity || participantIdentityFor(
      recovered.state.run,
      turn.participantId,
    );
    const validated = validateCollabRequest(request, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    if (
      writesTaskTree(recovered.state.run, nodeOf(recovered.state.run, normalized.nodeId))
      && normalized.outcome === 'propose'
    ) {
      return rejected(
        'report',
        'capture_required',
        'worktree proposals must be captured by the production scheduler before acceptance',
        normalized.requestId || null,
      );
    }
    const idempotencyKey = validated.details.idempotencyKey;
    const persistence = this.store.transact(
      request.runId,
      {
        idempotencyKey,
        requestDigest: requestDigest(normalized),
      },
      (state) => {
        const run = state.run;
        const scheduler = ensureSchedulerState(run);
        const activeTurn = run.turns.find((item) => item.turnId === normalized.turnId);
        const node = nodeOf(run, normalized.nodeId);
        const participant = node ? participantOf(run, node.participantId) : null;
        const stale =
          state.cancelling === true
          || run.status === 'cancelling'
          || !activeTurn
          || activeTurn.status !== 'active'
          || activeTurn.nodeId !== normalized.nodeId
          || activeTurn.attempt !== normalized.attempt
          || activeTurn.nodeRevision !== node?.nodeRevision
          || !turnInputsCompatibleWithPlan(run, activeTurn)
          || participantIdOf(identity) !== activeTurn.participantId;
        if (stale) {
          return {
            state,
            events: [],
            receipt: rejected(
              'report',
              COLLAB_ERROR_CODES.STALE_TURN,
              'turn is no longer active',
              normalized.requestId,
            ),
            result: rejected(
              'report',
              COLLAB_ERROR_CODES.STALE_TURN,
              'turn is no longer active',
              normalized.requestId,
            ),
          };
        }
        const callRefBinding = bindTurnCallRef(run, activeTurn, adapterResult?.callRef);
        if (!callRefBinding.ok) {
          const mismatch = rejected(
            'report',
            COLLAB_ERROR_CODES.STALE_TURN,
            callRefBinding.message,
            normalized.requestId,
          );
          return {
            state,
            events: [],
            receipt: mismatch,
            result: mismatch,
          };
        }
        let outcome = normalized.outcome;
        let messageFailure = null;
        const events = [];
        if (outcome !== 'fail' && Object.hasOwn(adapterResult || {}, 'relayMessage')) {
          const send = workerMessage(state, identity, activeTurn, adapterResult.relayMessage);
          if (send.status === COLLAB_STATUSES.VALIDATED) {
            const delivery = enqueueMessage(
              state,
              send.details.request,
              activeTurn.participantId,
              this.now(),
              activeTurn.turnId,
            );
            events.push({ type: 'message_enqueued', messageId: delivery.messageId,
              recipient: delivery.recipient, seq: delivery.seq });
            activeTurn.outgoingMessageId = delivery.messageId;
          } else {
            outcome = 'fail';
            messageFailure = { code: 'relay_message_invalid', message: send.error?.message || send.code };
          }
        }
        if (sessionUpdate?.sessionKey && sessionUpdate.sessionHandle) {
          scheduler.sessionHandles[sessionUpdate.sessionKey] = clone(
            sessionUpdate.sessionHandle,
          );
          Object.assign(activeTurn, clone(sessionUpdate.sessionFacts || {}));
          const intent = scheduler.dispatchIntents.find(
            (item) => item.turnId === activeTurn.turnId,
          );
          if (intent) Object.assign(intent, clone(sessionUpdate.sessionFacts || {}));
        }
        const executedMessageIds = new Set(activeTurn.inputSnapshot?.messageIds || []);
        for (const message of run.messages || []) {
          if (executedMessageIds.has(message.messageId) && !message.processedByTurn) {
            message.processedByTurn = activeTurn.turnId;
            message.processedAt = new Date(this.now()).toISOString();
          }
        }
        releaseTurnSlot(run, activeTurn);
        activeTurn.finishedAt = new Date(this.now()).toISOString();
        let receipt;
        if (outcome === 'wait') {
          activeTurn.status = 'waiting';
          activeTurn.waitingOn = [...(adapterResult?.waitingOn || [])];
          node.status = 'waiting';
          node.wait = {
            turnId: activeTurn.turnId,
            attempt: activeTurn.attempt,
            waitingOn: activeTurn.waitingOn,
            since: new Date(this.now()).toISOString(),
          };
          const queued = messageForParticipant(run, participant.participantId);
          if (queued.length > 0) {
            node.status = 'pending';
            node.wakePending = true;
          }
          if (!scheduler.noProgressSince) {
            scheduler.noProgressSince = new Date(this.now()).toISOString();
          }
          clearBlocked(run);
          run.status = 'active';
          receipt = completed('report', normalized.requestId, {
            accepted: true,
            outcome: 'wait',
            woke: queued.length > 0,
            turnId: activeTurn.turnId,
          });
        } else if (outcome === 'propose') {
          activeTurn.status = 'completed';
          node.status = 'completed';
          node.wait = null;
          node.wakePending = false;
          scheduler.noProgressSince = null;
          const result = {
            resultId: `result-${randomUUID()}`,
            runId: run.runId,
            nodeId: node.nodeId,
            nodeRevision: node.nodeRevision,
            participantId: participant.participantId,
            attempt: activeTurn.attempt,
            turnId: activeTurn.turnId,
            inputSnapshot: clone(activeTurn.inputSnapshot),
            body: clone(adapterResult?.body ?? null),
            status: 'accepted',
            acceptedAt: new Date(this.now()).toISOString(),
          };
          run.results.push(result);
          const delivery = appendInbox(state, {
            kind: 'turn_result',
            sender: participant.participantId,
            recipient: run.initiatorId,
            resultId: result.resultId,
            body: '',
          });
          result.resultMessageId = delivery.messageId;
          receipt = completed('report', normalized.requestId, {
            accepted: true,
            outcome: 'propose',
            resultId: result.resultId,
            turnId: activeTurn.turnId,
          });
        } else {
          activeTurn.status = 'failed';
          node.status = 'failed';
          node.wait = null;
          const failure = clone(
            messageFailure
            || adapterResult?.failure
            || adapterResult?.body?.error
            || {
              code: 'adapter_failure',
              message: `node ${node.nodeId} reported failure`,
            },
          );
          activeTurn.failure = failure;
          activeTurn.adapterStatus = adapterResult?.adapterStatus || null;
          activeTurn.adapterEvidence = clone(adapterResult?.adapterEvidence || null);
          node.failure = clone(failure);
          setBlocked(
            run,
            'node_failed',
            `node ${node.nodeId} failed: ${failure.message || failure.code || 'adapter failure'}`,
            {
              continueCondition: 'revise the plan, resume the node, or cancel the run',
              failureCode: failure.code || null,
              now: this.now(),
            },
          );
          receipt = completed('report', normalized.requestId, {
            accepted: true,
            outcome: 'fail',
            turnId: activeTurn.turnId,
          });
        }
        return {
          state,
          events: [...events, { type: 'turn_outcome_accepted', turnId: activeTurn.turnId, outcome }],
          receipt,
        };
      },
    );
    try {
      return await persistence;
    } catch (error) {
      if (error?.boundaryCommitted === true) {
        error.reportIdempotencyKey = idempotencyKey;
        error.committedReceipt = await this.store
          .readReceipt(request.runId, idempotencyKey)
          .catch(() => null);
      }
      throw error;
    }
  }

  async confirm(request, { identity: suppliedIdentity = null } = {}) {
    const recovered = await this.store.recover(request.runId);
    const identity = suppliedIdentity || identityFor(
      recovered.state.run,
      recovered.state.run.initiatorId,
    );
    const validated = validateCollabRequest(
      request,
      contextFor(recovered.state, identity),
    );
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    return this.store.transact(
      request.runId,
      {
        idempotencyKey: validated.details.idempotencyKey,
        requestDigest: requestDigest(normalized),
      },
      (state) => {
        const run = state.run;
        const candidate = run.candidates.find(
          (item) => item.candidateId === normalized.candidateId,
        );
        const existingConfirmation = state.confirmation;
        if (
          candidate?.status === 'confirmed'
          && existingConfirmation?.candidateId === candidate.candidateId
          && existingConfirmation.evidenceDigest === candidate.evidenceDigest
          && existingConfirmation.planRevision === run.planRevision
          && existingConfirmation.decision === normalized.decision
          && existingConfirmation.scopeDigest === candidate.scopeDigest
          && existingConfirmation.approvalDigest === candidate.approvalDigest
        ) {
          return {
            state,
            events: [],
            receipt: completed(
              'confirm',
              normalized.requestId,
              clone(existingConfirmation),
            ),
          };
        }
        if (
          !candidate
          || run.currentCandidateId !== normalized.candidateId
          || candidate.status !== 'frozen'
          || candidate.evidenceDigest !== normalized.evidenceDigest
          || candidate.planRevision !== run.planRevision
          || typeof candidate.scopeDigest !== 'string'
          || typeof candidate.approvalDigest !== 'string'
        ) {
          return {
            state,
            events: [],
            receipt: rejected(
              'confirm',
              COLLAB_ERROR_CODES.CANDIDATE_CHANGED,
              'candidate changed before confirmation was committed',
              normalized.requestId,
            ),
          };
        }
        // The candidate is visible for review as soon as it is frozen. An
        // accept publishes nothing until every planned node is accepted, so a
        // verify or review node that is still running holds the confirmation.
        const awaiting = normalized.decision === 'accept'
          ? nodesAwaitingAcceptance(run)
          : [];
        if (awaiting.length > 0) {
          return {
            state,
            events: [],
            receipt: makeCollabReceipt({
              action: 'confirm',
              status: COLLAB_STATUSES.WAITING,
              code: 'candidate_acceptance_pending',
              message: 'candidate acceptance waits for every planned node to complete',
              requestId: normalized.requestId,
              details: {
                candidateId: candidate.candidateId,
                evidenceDigest: candidate.evidenceDigest,
                decision: normalized.decision,
                unfinishedNodes: awaiting.map((node) => ({
                  nodeId: node.nodeId,
                  status: node.status,
                })),
              },
            }),
          };
        }
        const review = normalized.decision === 'accept' ? candidateReview(run, candidate) : {};
        if (review.error) {
          return {
            state,
            events: [],
            receipt: rejected('confirm', 'review_required', review.error, normalized.requestId),
          };
        }
        const confirmation = {
          ...(review.digest ? { reviewDigest: review.digest } : {}),
          candidateId: candidate.candidateId,
          evidenceDigest: candidate.evidenceDigest,
          decision: normalized.decision,
          planRevision: run.planRevision,
          scopeDigest: candidate.scopeDigest,
          approvalDigest: candidate.approvalDigest,
          confirmedAt: new Date(this.now()).toISOString(),
        };
        state.confirmation = confirmation;
        candidate.status = normalized.decision === 'accept' ? 'confirmed' : 'revising';
        return {
          state,
          events: [{ type: 'candidate_confirmed', candidateId: candidate.candidateId }],
          receipt: completed('confirm', normalized.requestId, clone(confirmation)),
        };
      },
    );
  }

  async authorize(request, { identity: suppliedIdentity = null } = {}) {
    let queueScope = `request:${request?.requestId || request?.approvalId || 'unknown'}`;
    if (request?.runId) {
      try {
        const recovered = await this.store.recover(request.runId);
        const pending = recovered.state.run.pendingApprovals?.[request.approvalId];
        queueScope = `turn:${pending?.turnId || queueScope}`;
      } catch {
        // Validation or durable recovery will return the authoritative failure.
      }
    }
    const queueKey = `${request?.runId || ''}\0${queueScope}`;
    const previous = this.authorizationChains.get(queueKey) || Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(() => this.#authorize(request, { identity: suppliedIdentity }));
    this.authorizationChains.set(queueKey, current);
    current
      .finally(() => {
        if (this.authorizationChains.get(queueKey) === current) {
          this.authorizationChains.delete(queueKey);
        }
      })
      .catch(() => {});
    return current;
  }

  async #recoverOfficialAuthorization(runId, normalized, authorizationDigest) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    const scheduler = ensureSchedulerState(run);
    const pendingApproval = run.pendingApprovals?.[normalized.approvalId];
    const intent = scheduler.authorizationIntents?.[normalized.approvalId];
    if (
      !pendingApproval
      || !intent
      || intent.requestDigest !== authorizationDigest
      || intent.decision !== normalized.decision
      || intent.officialRequestId !== pendingApproval.officialRequestId
    ) {
      return {
        ok: false,
        code: 'permission_recovery_mismatch',
        message: 'durable authorization intent no longer matches the retry',
      };
    }
    const turn = run.turns.find(
      (item) => item.turnId === pendingApproval.turnId,
    );
    const node = turn ? nodeOf(run, turn.nodeId) : null;
    const participant = node ? participantOf(run, node.participantId) : null;
    if (!turn || !node || !participant) {
      return {
        ok: false,
        code: COLLAB_ERROR_CODES.STALE_TURN,
        message: 'authorization recovery lost its current turn, node, or participant',
      };
    }
    const selection = await this.#selectAdapter(participant, { node });
    if (!selection.ok) return selection;
    const session = scheduler.sessionHandles?.[
      turn.sessionHandleKey || turn.sessionKey
    ] || null;
    const durableAcknowledgement = authorizationAcknowledgementOf(
      intent,
      intent.continuation,
    );
    const observed = await this.runtime.reconcilePermissionDecision({
      run,
      pendingApproval: {
        ...clone(pendingApproval),
        decision: normalized.decision,
      },
      adapter: selection.adapter,
      session,
      cursor: intent.eventCursor ?? pendingApproval.providerEventSeq ?? 0,
      durableAcknowledgements: durableAcknowledgement
        ? [clone(durableAcknowledgement)]
        : [],
    });
    return {
      ...observed,
      state: recovered.state,
      intent: clone(intent),
    };
  }

  async #authorize(request, { identity: suppliedIdentity = null } = {}) {
    const recovered = await this.store.recover(request.runId);
    const captured = this.runtime.captureTrustedState(recovered.state);
    if (!captured?.ok) {
      await this.#blockTrustedStateFailure(request.runId, captured);
      return rejected(
        'authorize',
        captured?.code || 'runtime_state_corrupt',
        captured?.message || 'trusted collaboration state could not be captured',
        request?.requestId,
      );
    }
    const identity = suppliedIdentity;
    const validated = validateCollabRequest(
      request,
      contextFor(recovered.state, identity),
    );
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    const authorizationDigest = requestDigest(normalized);
    const replay = recovered.receipts.get(validated.details.idempotencyKey);
    let recoveryObservation = null;
    if (replay) {
      if (replay.requestDigest !== authorizationDigest) {
        return rejected(
          'authorize',
          'idempotency_conflict',
          'authorization request ID was already used for a different decision or approval',
          normalized.requestId,
        );
      }
      const replayScheduler = ensureSchedulerState(recovered.state.run);
      const replayIntent =
        replayScheduler.authorizationIntents?.[normalized.approvalId];
      if (
        replayIntent?.status === 'completed'
        && replayIntent.requestDigest === authorizationDigest
        && replayIntent.receipt
      ) {
        if (replayIntent.receipt.details?.continuationStatus === 'pending') {
          return this.#resumeDeferredAuthorizedProposal({
            runId: request.runId,
            normalized,
            authorizationDigest,
          });
        }
        return clone(replayIntent.receipt);
      }
      if (replay.receipt?.status !== COLLAB_STATUSES.EFFECT_UNKNOWN) {
        return clone(replay.receipt);
      }
      const observed = await this.#recoverOfficialAuthorization(
        request.runId,
        normalized,
        authorizationDigest,
      );
      if (!observed?.ok) return clone(replay.receipt);
      if (observed.status === 'decision_delivered') {
        await this.store.transact(request.runId, {}, (state) => {
          const scheduler = ensureSchedulerState(state.run);
          const intent = scheduler.authorizationIntents?.[normalized.approvalId];
          if (!canObserveDecision(state, intent, authorizationDigest)) return { state, events: [] };
          intent.status = 'decision_delivered';
          intent.eventCursor = observed.cursor;
          intent.lastObservedAt = new Date(this.now()).toISOString();
          persistAuthorizationAcknowledgement(intent, observed);
          return {
            state,
            events: [{
              type: 'authorization_decision_observed',
              approvalId: normalized.approvalId,
              turnId: replayIntent?.turnId || null,
            }],
          };
        });
        return clone(replay.receipt);
      }
      recoveryObservation = observed;
    }
    const pendingApproval = recovered.state.run.pendingApprovals?.[normalized.approvalId];
    if (!pendingApproval) {
      return rejected(
        'authorize',
        COLLAB_ERROR_CODES.NOT_FOUND,
        'approvalId does not match an official pending permission request',
        normalized.requestId,
      );
    }
    if (
      !recoveryObservation
      && (
        pendingApproval.status === 'consumed'
        || recovered.state.run.approvals?.[normalized.approvalId]
      )
    ) {
      return rejected(
        'authorize',
        'approval_consumed',
        'permission approval was already consumed',
        normalized.requestId,
      );
    }
    if (!identity || pendingApproval.userId !== identity.id) {
      return rejected(
        'authorize',
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        'only the user bound to the pending permission request may authorize it',
        normalized.requestId,
      );
    }
    if (!recoveryObservation) {
      const priorScheduler = ensureSchedulerState(recovered.state.run);
      const priorIntent =
        priorScheduler.authorizationIntents?.[normalized.approvalId];
      if (
        priorIntent
        && ['dispatching', 'effect_unknown', 'decision_delivered']
          .includes(priorIntent.status)
      ) {
        if (
          priorIntent.requestDigest !== authorizationDigest
          || priorIntent.decision !== normalized.decision
        ) {
          return rejected(
            'authorize',
            'decision_conflict',
            'approval already has a different durable authorization intent',
            normalized.requestId,
          );
        }
        const observed = await this.#recoverOfficialAuthorization(
          request.runId,
          normalized,
          authorizationDigest,
        );
        if (observed?.ok && observed.status === 'decision_delivered') {
          const receipt = effectUnknown(
            'authorize',
            normalized.requestId,
            'official events prove the decision was delivered without a committed continuation',
            {
              approvalId: normalized.approvalId,
              turnId: priorIntent.turnId,
            },
          );
          return this.store.transact(
            request.runId,
            {
              idempotencyKey: validated.details.idempotencyKey,
              requestDigest: authorizationDigest,
            },
            (state) => {
              const scheduler = ensureSchedulerState(state.run);
              const intent =
                scheduler.authorizationIntents?.[normalized.approvalId];
              if (!canObserveDecision(state, intent, authorizationDigest)) {
                return { state, events: [], result: rejected(
                  'authorize', 'permission_recovery_mismatch',
                  'permission request changed before acknowledgement recovery', normalized.requestId,
                ) };
              }
              intent.status = 'decision_delivered';
              intent.receipt = clone(receipt);
              intent.eventCursor = observed.cursor ?? intent.eventCursor ?? 0;
              persistAuthorizationAcknowledgement(intent, observed);
              return {
                state,
                events: [{
                  type: 'authorization_decision_observed',
                  approvalId: normalized.approvalId,
                  turnId: priorIntent.turnId,
                }],
                receipt,
              };
            },
          );
        }
        if (
          priorIntent.status === 'decision_delivered'
          && pendingApproval.status === 'pending'
          && !observed?.ok
        ) {
          const receipt = priorIntent.receipt || effectUnknown(
            'authorize',
            normalized.requestId,
            'official events prove the decision was delivered without a committed continuation',
            {
              approvalId: normalized.approvalId,
              turnId: priorIntent.turnId,
            },
          );
          return this.store.transact(
            request.runId,
            {
              idempotencyKey: validated.details.idempotencyKey,
              requestDigest: authorizationDigest,
            },
            (state) => {
              const scheduler = ensureSchedulerState(state.run);
              const intent =
                scheduler.authorizationIntents?.[normalized.approvalId];
              const currentPending =
                state.run.pendingApprovals?.[normalized.approvalId];
              if (
                !intent
                || intent.requestDigest !== authorizationDigest
                || intent.decision !== normalized.decision
              ) {
                return {
                  state,
                  events: [],
                  result: rejected(
                    'authorize',
                    'decision_conflict',
                    'approval already has a different durable authorization intent',
                    normalized.requestId,
                  ),
                };
              }
              if (intent.status !== 'decision_delivered') {
                return {
                  state,
                  events: [],
                  result: rejected(
                    'authorize',
                    'permission_recovery_mismatch',
                    'durable authorization intent changed before receipt persistence',
                    normalized.requestId,
                  ),
                };
              }
              if (!currentPending) {
                return {
                  state,
                  events: [],
                  result: rejected(
                    'authorize',
                    COLLAB_ERROR_CODES.NOT_FOUND,
                    'approvalId does not match an official pending permission request',
                    normalized.requestId,
                  ),
                };
              }
              if (
                currentPending.status === 'consumed'
                || state.run.approvals?.[normalized.approvalId]
              ) {
                return {
                  state,
                  events: [],
                  result: rejected(
                    'authorize',
                    'approval_consumed',
                    'permission approval was already consumed',
                    normalized.requestId,
                  ),
                };
              }
              if (currentPending.status !== 'pending') {
                return {
                  state,
                  events: [],
                  result: rejected(
                    'authorize',
                    'permission_recovery_mismatch',
                    'pending permission request is no longer open for authorization recovery',
                    normalized.requestId,
                  ),
                };
              }
              if (currentPending.userId !== identity?.id) {
                return {
                  state,
                  events: [],
                  result: rejected(
                    'authorize',
                    COLLAB_ERROR_CODES.UNAUTHORIZED,
                    'only the user bound to the pending permission request may authorize it',
                    normalized.requestId,
                  ),
                };
              }
              if (!intent.receipt) {
                intent.receipt = clone(receipt);
              }
              return { state, events: [], receipt };
            },
          );
        }
        if (observed?.ok) recoveryObservation = observed;
      }
    }
    let prepared;
    if (recoveryObservation) {
      prepared = await this.store.transact(request.runId, {}, (state) => {
        const run = state.run;
        const scheduler = ensureSchedulerState(run);
        const currentPending = run.pendingApprovals?.[normalized.approvalId];
        const intent = scheduler.authorizationIntents?.[normalized.approvalId];
        const turn = currentPending
          ? run.turns.find((item) => item.turnId === currentPending.turnId)
          : null;
        const node = turn ? nodeOf(run, turn.nodeId) : null;
        // A terminal continuation blocked by a sibling has already consumed
        // this decision. Only that exact unresolved conflict may be reconciled.
        const previous = run.approvals?.[normalized.approvalId];
        const siblingConflict = currentPending?.status === 'consumed'
          && currentPending.authorizationStatus === 'effect_unknown'
          && previous?.status === 'effect_unknown'
          && previous.conflictingApprovalIds?.length > 0
          && previous.turnId === currentPending.turnId
          && previous.decision === normalized.decision;
        if (
          !currentPending
          || !intent
          || !turn
          || !node
          || cancellationCommitted(state, turn, node)
          || cancellationRequested(state, turn, node)
          || (!siblingConflict && (
            previous || !['pending', 'effect_unknown'].includes(currentPending.status)
          ))
          || !['dispatching', 'effect_unknown', 'decision_delivered'].includes(intent.status)
          || !['permission_required', 'effect_unknown'].includes(turn.status)
          || !['permission_required', 'effect_unknown'].includes(node.status)
          || currentPending.userId !== identity.id
          || currentPending.turnId !== intent.turnId
          || currentPending.officialRequestId !== intent.officialRequestId
          || node.nodeId !== intent.nodeId
          || node.nodeRevision !== intent.nodeRevision
          || intent.grantVersion !== currentPending.grantVersion
          || node.nodeRevision !== currentPending.nodeRevision
          || turn.nodeRevision !== currentPending.nodeRevision
          || currentPending.grantVersion !== (node.grantVersion || 1)
          || intent.requestDigest !== authorizationDigest
          || intent.decision !== normalized.decision
        ) {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: rejected(
                'authorize',
                'permission_recovery_mismatch',
                'official authorization evidence no longer matches the pending turn',
                normalized.requestId,
              ),
            },
          };
        }
        intent.status = 'dispatching';
        intent.eventCursor = recoveryObservation.cursor ?? intent.eventCursor ?? 0;
        intent.recoveryAttempt = (intent.recoveryAttempt || 0) + 1;
        intent.recoveredAt = new Date(this.now()).toISOString();
        currentPending.status = 'pending';
        currentPending.authorizationStatus = 'recovering';
        turn.status = 'permission_required';
        node.status = 'permission_required';
        return {
          state,
          events: [{
            type: 'authorization_recovery_started',
            approvalId: normalized.approvalId,
            turnId: turn.turnId,
          }],
          result: { ok: true, intent: clone(intent) },
        };
      });
    } else {
      prepared = await this.store.transact(
      request.runId,
      {
        idempotencyKey: validated.details.idempotencyKey,
        requestDigest: authorizationDigest,
      },
      (state) => {
        const run = state.run;
        const scheduler = ensureSchedulerState(run);
        const currentPending = run.pendingApprovals?.[normalized.approvalId];
        if (!currentPending) {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: rejected(
                'authorize',
                COLLAB_ERROR_CODES.NOT_FOUND,
                'approvalId does not match an official pending permission request',
                normalized.requestId,
              ),
            },
          };
        }
        if (
          currentPending.status === 'consumed'
          || run.approvals?.[normalized.approvalId]
        ) {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: rejected(
                'authorize',
                'approval_consumed',
                'permission approval was already consumed',
                normalized.requestId,
              ),
            },
          };
        }
        const turn = run.turns.find(
          (item) => item.turnId === currentPending.turnId,
        );
        const node = turn ? nodeOf(run, turn.nodeId) : null;
        const participant = node ? participantOf(run, node.participantId) : null;
        if (
          !turn
          || !node
          || !participant
          || currentPending.approvalId !== normalized.approvalId
          || currentPending.runId !== run.runId
          || currentPending.nodeId !== node.nodeId
          || currentPending.participantId !== participant.participantId
          || currentPending.adapterId !== participant.adapterId
          || currentPending.turnId !== turn.turnId
          || turn.status !== 'permission_required'
          || currentPending.nodeRevision !== turn.nodeRevision
          || turn.nodeRevision !== node.nodeRevision
          || currentPending.grantVersion !== (node.grantVersion || 1)
        ) {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: rejected(
                'authorize',
                COLLAB_ERROR_CODES.STALE_TURN,
                'permission approval no longer matches the current run, node, turn, adapter, or grant',
                normalized.requestId,
              ),
            },
          };
        }
        if (currentPending.userId !== identity?.id) {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: rejected(
                'authorize',
                COLLAB_ERROR_CODES.UNAUTHORIZED,
                'only the user bound to the pending permission request may authorize it',
                normalized.requestId,
              ),
            },
          };
        }
        if (
          !Number.isFinite(currentPending.expiresAt)
          || this.now() >= currentPending.expiresAt
        ) {
          currentPending.status = 'expired';
          return {
            state,
            events: [{ type: 'authorization_expired', approvalId: normalized.approvalId }],
            result: {
              ok: false,
              receipt: rejected(
                'authorize',
                'approval_expired',
                'approval request has expired',
                normalized.requestId,
              ),
            },
          };
        }

        const previousIntent = scheduler.authorizationIntents[normalized.approvalId];
        if (previousIntent && previousIntent.requestDigest !== authorizationDigest) {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: rejected(
                'authorize',
                'decision_conflict',
                'approval already has a different durable authorization intent',
                normalized.requestId,
              ),
            },
          };
        }
        if (previousIntent?.status === 'completed') {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: rejected(
                'authorize',
                'approval_consumed',
                'permission approval was already consumed',
                normalized.requestId,
              ),
            },
          };
        }
        if (previousIntent?.status === 'decision_delivered') {
          const receipt = previousIntent.receipt || effectUnknown(
            'authorize',
            normalized.requestId,
            'official events prove the decision was delivered without a committed continuation',
            {
              approvalId: normalized.approvalId,
              turnId: previousIntent.turnId,
            },
          );
          if (!previousIntent.receipt) {
            previousIntent.receipt = clone(receipt);
          }
          return { state, events: [], receipt };
        }
        if (
          previousIntent
          && ['dispatching', 'effect_unknown'].includes(previousIntent.status)
        ) {
          const receipt = previousIntent.receipt || effectUnknown(
            'authorize',
            normalized.requestId,
            'authorization dispatch has no committed outcome and cannot be repeated',
            { approvalId: normalized.approvalId, turnId: turn.turnId },
          );
          previousIntent.status = 'effect_unknown';
          previousIntent.receipt = clone(receipt);
          previousIntent.unknownReason =
            'authorization dispatch was not followed by a committed effect receipt';
          currentPending.status = 'effect_unknown';
          turn.status = 'effect_unknown';
          turn.unknownReason = previousIntent.unknownReason;
          releaseTurnSlot(run, turn);
          node.status = 'effect_unknown';
          node.wait = null;
          const blocked = setBlocked(
            run,
            'effect_unknown',
            `authorization for ${normalized.approvalId} has an unknown effect`,
            {
              continueCondition: 'resume after confirming termination or isolating the permission continuation',
              now: this.now(),
            },
          );
          scheduler.blocked = clone(blocked);
          return {
            state,
            events: [{
              type: 'authorization_effect_unknown',
              approvalId: normalized.approvalId,
              turnId: turn.turnId,
            }],
            result: { ok: false, receipt },
          };
        }

        const intent = {
          approvalId: normalized.approvalId,
          requestId: normalized.requestId,
          requestDigest: authorizationDigest,
          decision: normalized.decision,
          status: 'dispatching',
          runId: run.runId,
          nodeId: node.nodeId,
          nodeRevision: node.nodeRevision,
          turnId: turn.turnId,
          participantId: participant.participantId,
          adapterId: participant.adapterId,
          userId: currentPending.userId,
          officialRequestId: currentPending.officialRequestId,
          actionDigest: currentPending.actionDigest,
          providerActionDigest: currentPending.providerActionDigest,
          grantVersion: currentPending.grantVersion,
          expiresAt: currentPending.expiresAt,
          eventCursor: currentPending.providerEventSeq ?? 0,
          acknowledgement: null,
          preparedAt: new Date(this.now()).toISOString(),
          attempt: (previousIntent?.attempt || 0) + 1,
        };
        scheduler.authorizationIntents[normalized.approvalId] = intent;
        currentPending.authorizationStatus = 'dispatching';
        return {
          state,
          events: [{
            type: 'authorization_intent',
            approvalId: normalized.approvalId,
            turnId: turn.turnId,
          }],
          result: { ok: true, intent: clone(intent) },
        };
      },
      );
    }
    if (!prepared?.ok) return prepared.receipt || prepared;

    let authorized = recoveryObservation;
    if (!authorized) {
      let dispatchError = null;
      try {
        authorized = await this.runtime.authorizePendingApproval({
          run: recovered.state.run,
          pendingApproval,
          identity,
          decision: normalized.decision,
          requestId: normalized.requestId,
        });
      } catch (error) {
        dispatchError = error;
      }
      if (dispatchError) {
        const observed = await this.#recoverOfficialAuthorization(
          request.runId,
          normalized,
          authorizationDigest,
        ).catch(() => null);
        authorized = observed?.ok && [
          'resumed',
          'denied',
          'permission_required',
          'decision_delivered',
        ].includes(observed.status)
          ? observed
          : {
              kind: 'effect_unknown',
              ok: false,
              status: 'effect_unknown',
              code: dispatchError?.code || COLLAB_ERROR_CODES.EFFECT_UNKNOWN,
              message: dispatchError?.message || String(dispatchError),
              sideEffect: 'unknown',
            };
      }
    }
    if (
      authorized?.kind === 'effect_unknown'
      || authorized?.status === COLLAB_STATUSES.EFFECT_UNKNOWN
      || authorized?.sideEffect === 'unknown'
    ) {
      const receipt = effectUnknown(
        'authorize',
        normalized.requestId,
        authorized?.message || 'permission continuation has an unknown effect',
        {
          approvalId: normalized.approvalId,
          turnId: prepared.intent.turnId,
        },
      );
      try {
        return await this.store.transact(
          request.runId,
          {
            idempotencyKey: validated.details.idempotencyKey,
            requestDigest: authorizationDigest,
          },
          (state) => {
            const run = state.run;
            const scheduler = ensureSchedulerState(run);
            const intent = scheduler.authorizationIntents[normalized.approvalId];
            const turn = run.turns.find((item) => item.turnId === prepared.intent.turnId);
            const node = turn ? nodeOf(run, turn.nodeId) : null;
            if (intent) {
              intent.status = 'effect_unknown';
              intent.receipt = clone(receipt);
              intent.unknownReason =
                authorized?.message || 'permission continuation outcome is unknown';
              intent.failedAt = new Date(this.now()).toISOString();
              persistAuthorizationAcknowledgement(intent, authorized);
            }
            const events = [{
              type: 'authorization_effect_unknown',
              approvalId: normalized.approvalId,
              turnId: prepared.intent.turnId,
            }];
            if (cancellationCommitted(state, turn, node) || cancellationRequested(state, turn, node)) {
              return { state, events, receipt };
            }
            const currentPending = run.pendingApprovals?.[normalized.approvalId];
            if (currentPending) currentPending.status = 'effect_unknown';
            if (turn) {
              turn.status = 'effect_unknown';
              turn.unknownReason =
                authorized?.message || 'permission continuation outcome is unknown';
              turn.permissionStatus = 'effect_unknown';
              releaseTurnSlot(run, turn);
            }
            if (node) {
              node.status = 'effect_unknown';
              node.wait = null;
            }
            const blocked = setBlocked(
              run,
              'effect_unknown',
              `authorization for ${normalized.approvalId} has an unknown effect: ${
                authorized?.message || 'no provider outcome'
              }`,
              {
                continueCondition: 'resume after confirming termination or isolating the permission continuation',
                now: this.now(),
              },
            );
            scheduler.blocked = clone(blocked);
            return {
              state,
              events,
              receipt,
            };
          },
        );
      } catch {
        return receipt;
      }
    }
    if (authorized?.status === 'decision_delivered') {
      const receipt = effectUnknown(
        'authorize',
        normalized.requestId,
        'official events prove the decision was delivered but no continuation outcome is available',
        {
          approvalId: normalized.approvalId,
          turnId: prepared.intent.turnId,
        },
      );
      await this.store.transact(request.runId, {}, (state) => {
        const scheduler = ensureSchedulerState(state.run);
        const intent = scheduler.authorizationIntents?.[normalized.approvalId];
        if (intent) {
          intent.status = 'decision_delivered';
          intent.receipt = clone(receipt);
          intent.eventCursor = authorized.cursor ?? intent.eventCursor ?? 0;
          persistAuthorizationAcknowledgement(intent, authorized);
          intent.lastObservedAt = new Date(this.now()).toISOString();
        }
        return {
          state,
          events: [{
            type: 'authorization_decision_observed',
            approvalId: normalized.approvalId,
            turnId: prepared.intent.turnId,
          }],
        };
      });
      return receipt;
    }
    if (!authorized?.ok) {
      await this.store.transact(request.runId, {}, (state) => {
        const scheduler = ensureSchedulerState(state.run);
        const intent = scheduler.authorizationIntents[normalized.approvalId];
        if (intent?.status === 'dispatching') {
          intent.status = 'failed_before_effect';
          intent.failure = {
            code: authorized?.code || 'permission_transport_unavailable',
            message:
              authorized?.message || 'permission continuation could not be verified',
          };
          intent.failedAt = new Date(this.now()).toISOString();
        }
        const currentPending = state.run.pendingApprovals?.[normalized.approvalId];
        if (currentPending && authorized?.code === 'approval_expired') {
          currentPending.status = 'expired';
        }
        return {
          state,
          events: [{
            type: 'authorization_failed_before_effect',
            approvalId: normalized.approvalId,
            code: authorized?.code || 'permission_transport_unavailable',
          }],
        };
      }).catch(() => {});
      return rejected(
        'authorize',
        authorized?.code || 'permission_transport_unavailable',
        authorized?.message || 'permission continuation could not be verified',
        normalized.requestId,
      );
    }
    const continuation = await this.store.recover(request.runId);
    const continuationRun = continuation.state.run;
    const continuationTurn = continuationRun.turns?.find(
      (item) => item.turnId === prepared.intent.turnId,
    );
    const continuationNode = continuationTurn
      ? nodeOf(continuationRun, continuationTurn.nodeId)
      : null;
    const continuationCancelled = cancellationCommitted(
      continuation.state,
      continuationTurn,
      continuationNode,
    );
    const continuationCancelling = cancellationRequested(
      continuation.state,
      continuationTurn,
      continuationNode,
    );
    const managedProposal = (
      continuationTurn?.purpose === 'initiator'
      || continuationNode?.nodeId === continuationRun.managedInitiator?.node?.nodeId
    );
    const nextPermission = (
      !continuationCancelled
      && !continuationCancelling
      && authorized.status === 'permission_required'
    );
    const continuationParticipant = nextPermission && continuationNode
      ? participantOf(continuationRun, continuationNode.participantId)
      : null;
    const nextApprovals = nextPermission && continuationParticipant
      ? await this.runtime.createPermissionApprovals({
        run: continuationRun,
        node: continuationNode,
        turn: continuationTurn,
        participant: continuationParticipant,
        session: authorized.session,
        executionFence: continuationTurn.executionFence || null,
        permissionRequests: authorized.permissionRequests,
      })
      : null;
    if (
      !continuationCancelled
      && !continuationCancelling
      && authorized.outcome === 'propose'
      && (
        managedProposal
        || (
          !managedProposal
          && writesTaskTree(continuationRun, continuationNode)
        )
      )
    ) {
      const finalIdempotencyKey = recoveryObservation && replay
        ? `${validated.details.idempotencyKey}:recovery:${prepared.intent.recoveryAttempt}`
        : validated.details.idempotencyKey;
      return this.#completeDeferredAuthorizedProposal({
        runId: request.runId,
        normalized,
        authorized,
        authorizationDigest,
        idempotencyKey: finalIdempotencyKey,
        managed: managedProposal,
      });
    }
    const finalIdempotencyKey = recoveryObservation
      ? `${validated.details.idempotencyKey}:recovery:${prepared.intent.recoveryAttempt}`
      : validated.details.idempotencyKey;
    const finalReceipt = await this.store.transact(
      request.runId,
      {
        idempotencyKey: finalIdempotencyKey,
        requestDigest: authorizationDigest,
      },
      (state) => {
        const run = state.run;
        const scheduler = ensureSchedulerState(run);
        const currentPending = run.pendingApprovals?.[normalized.approvalId];
        const intent = scheduler.authorizationIntents[normalized.approvalId];
        if (
          !intent
          || intent.status !== 'dispatching'
          || intent.requestDigest !== authorizationDigest
        ) {
          const receipt = effectUnknown(
            'authorize',
            normalized.requestId,
            'provider continuation completed without the expected durable authorization intent',
            { approvalId: normalized.approvalId },
          );
          if (intent) {
            intent.status = 'effect_unknown';
            intent.receipt = clone(receipt);
            persistAuthorizationAcknowledgement(intent, authorized);
          }
          return { state, events: [], receipt };
        }
        const fenceAfterProvider = (message) => {
          const receipt = effectUnknown(
            'authorize',
            normalized.requestId,
            message,
            {
              approvalId: normalized.approvalId,
              turnId: intent.turnId,
            },
          );
          intent.status = 'effect_unknown';
          intent.receipt = clone(receipt);
          intent.unknownReason = message;
          intent.failedAt = new Date(this.now()).toISOString();
          persistAuthorizationAcknowledgement(intent, authorized);
          const currentPending = run.pendingApprovals?.[normalized.approvalId];
          const currentTurn = run.turns.find(
            (item) => item.turnId === intent.turnId,
          );
          const currentNode = currentTurn
            ? nodeOf(run, currentTurn.nodeId)
            : null;
          if (currentPending) {
            currentPending.authorizationStatus = 'effect_unknown';
          }
          if (currentTurn) {
            currentTurn.status = 'effect_unknown';
            currentTurn.unknownReason = message;
            currentTurn.permissionStatus = 'effect_unknown';
            releaseTurnSlot(run, currentTurn);
          }
          if (currentNode) {
            currentNode.status = 'effect_unknown';
            currentNode.wait = null;
          }
          const blocked = setBlocked(
            run,
            'effect_unknown',
            message,
            {
              continueCondition: 'resume after confirming termination or isolating the permission continuation',
              now: this.now(),
            },
          );
          scheduler.blocked = clone(blocked);
          return {
            state,
            events: [{
              type: 'authorization_effect_unknown',
              approvalId: normalized.approvalId,
              turnId: intent.turnId,
            }],
            receipt,
          };
        };
        if (!currentPending || currentPending.status === 'consumed') {
          return fenceAfterProvider(
            'permission approval changed after the provider continuation completed',
          );
        }
        const turn = run.turns.find((item) => item.turnId === currentPending.turnId);
        const node = turn ? nodeOf(run, turn.nodeId) : null;
        if (cancellationCommitted(state, turn, node)) {
          const receipt = cancelled(
            'authorize',
            normalized.requestId,
            'late permission continuation was ignored after cancellation committed',
            {
              approvalId: normalized.approvalId,
              turnId: intent.turnId,
              nodeId: intent.nodeId,
            },
          );
          intent.status = 'cancelled';
          intent.receipt = clone(receipt);
          intent.cancelledAt = new Date(this.now()).toISOString();
          intent.lateContinuation = clone(authorized.evidence || null);
          for (const approval of Object.values(run.pendingApprovals || {})) {
            if (approval.turnId === currentPending.turnId && approval.status === 'pending') {
              approval.status = 'cancelled';
              approval.authorizationStatus = 'cancelled';
              approval.usedAt = intent.cancelledAt;
            }
          }
          if (turn) {
            turn.permissionStatus = 'cancelled';
            turn.permissionRequests = [];
            turn.permissionEvidence = clone(authorized.evidence || null);
            turn.permissionTermination = clone(authorized.termination || null);
            releaseTurnSlot(run, turn);
          }
          if (node) {
            node.status = 'cancelled';
            node.wait = null;
          }
          return {
            state,
            events: [{
              type: 'authorization_ignored_after_cancel',
              approvalId: normalized.approvalId,
              turnId: intent.turnId,
            }],
            receipt,
          };
        }
        if (cancellationRequested(state, turn, node)) {
          const receipt = effectUnknown(
            'authorize',
            normalized.requestId,
            'permission continuation completed while cancellation was in progress',
            {
              approvalId: normalized.approvalId,
              turnId: intent.turnId,
              nodeId: intent.nodeId,
            },
          );
          intent.status = 'effect_unknown';
          intent.receipt = clone(receipt);
          intent.unknownReason = receipt.error.message;
          intent.failedAt = new Date(this.now()).toISOString();
          persistAuthorizationAcknowledgement(intent, authorized);
          currentPending.authorizationStatus = 'effect_unknown';
          return {
            state,
            events: [{
              type: 'authorization_effect_unknown_during_cancel',
              approvalId: normalized.approvalId,
              turnId: intent.turnId,
            }],
            receipt,
          };
        }
        if (
          !turn
          || !node
          || currentPending.turnId !== intent.turnId
          || currentPending.nodeId !== intent.nodeId
          || currentPending.actionDigest !== intent.actionDigest
          || currentPending.grantVersion !== intent.grantVersion
          || node.nodeRevision !== intent.nodeRevision
          || turn.status !== 'permission_required'
          || turn.nodeRevision !== currentPending.nodeRevision
          || node.nodeRevision !== currentPending.nodeRevision
          || currentPending.grantVersion !== (node.grantVersion || 1)
        ) {
          return fenceAfterProvider(
            'permission approval no longer matches the current turn, node, or grant after the provider effect',
          );
        }
        if (nextPermission && (
          !nextApprovals?.ok
          || nextApprovals.approvals.length === 0
          || nextApprovals.approvals.some((approval) =>
            run.pendingApprovals[approval.approvalId]
            || approval.nodeRevision !== node.nodeRevision
            || approval.grantVersion !== currentPending.grantVersion
          )
        )) {
          return fenceAfterProvider(
            nextApprovals?.message || 'the next permission request could not be bound to the current turn',
          );
        }
        const pendingSiblings = pendingApprovalsForTurn(run, turn.turnId).filter(
          (approval) => approval.approvalId !== normalized.approvalId,
        );
        if (!nextPermission && pendingSiblings.length > 0) {
          return siblingContinuationConflict({
            state,
            run,
            scheduler,
            turn,
            node,
            currentPending,
            intent,
            normalized,
            authorized,
            siblings: pendingSiblings,
            now: this.now,
          });
        }
        intent.status = 'completed';
        intent.completedAt = new Date(this.now()).toISOString();
        intent.termination = clone(authorized.termination || null);
        intent.permissionDenials = clone(authorized.permissionDenials || []);
        persistAuthorizationAcknowledgement(intent, authorized);
        currentPending.status = 'consumed';
        currentPending.authorizationStatus = 'completed';
        currentPending.usedAt = new Date(this.now()).toISOString();
        run.approvals = {
          ...(run.approvals || {}),
          [normalized.approvalId]: {
            approvalId: normalized.approvalId,
            decision: normalized.decision,
            decidedAt: currentPending.usedAt,
            turnId: turn.turnId,
            nodeId: node.nodeId,
            userId: currentPending.userId,
            officialRequestId: currentPending.officialRequestId,
            actionDigest: currentPending.actionDigest,
            grantVersion: currentPending.grantVersion,
            expiresAt: currentPending.expiresAt,
            usedAt: currentPending.usedAt,
            continuation: clone(authorized.evidence || null),
            termination: clone(authorized.termination || null),
          },
        };
        turn.permissionStatus = 'consumed';
        turn.permissionDecision = normalized.decision;
        turn.permissionEvidence = clone(authorized.evidence || null);
        turn.permissionTermination = clone(authorized.termination || null);
        scheduler.blocked = null;
        if (nextPermission) {
          const recorded = this.#recordPermissionRequired(state, {
            turn,
            node,
            sessionKey: turn.sessionHandleKey || turn.sessionKey,
          }, {
            adapterResult: {
              status: 'permission_required',
              permissionRequests: authorized.permissionRequests,
              evidence: authorized.evidence,
              callRef: turn.adapterCallRef || null,
            },
            approvalReceipt: nextApprovals,
            session: authorized.session,
          });
          const approvalIds = pendingApprovalsForTurn(run, turn.turnId)
            .map((approval) => approval.approvalId);
          return {
            ...recorded,
            receipt: completed('authorize', normalized.requestId, {
              approvalId: normalized.approvalId,
              decision: normalized.decision,
              turnId: turn.turnId,
              permissionRequired: true,
              approvalIds,
            }),
          };
        }
        releaseTurnSlot(run, turn);
        if (normalized.decision === 'deny' || authorized.outcome === 'fail') {
          turn.status = 'denied';
          node.status = 'failed';
          node.wait = null;
          const blocked = setBlocked(
            run,
            normalized.decision === 'deny' ? 'permission_denied' : 'node_failed',
            normalized.decision === 'deny'
              ? `user denied permission for node ${node.nodeId}`
              : `node ${node.nodeId} failed after permission continuation`,
            {
              continueCondition: 'revise the plan, resume with a new official request, or cancel the run',
              now: this.now(),
            },
          );
          scheduler.blocked = clone(blocked);
        } else if (authorized.outcome === 'wait') {
          turn.status = 'waiting';
          turn.waitingOn = clone(authorized.waitingOn || []);
          node.status = 'waiting';
          node.wait = {
            turnId: turn.turnId,
            attempt: turn.attempt,
            waitingOn: clone(authorized.waitingOn || []),
            since: new Date(this.now()).toISOString(),
          };
          run.status = 'waiting';
        } else {
          turn.status = 'completed';
          turn.finishedAt = new Date(this.now()).toISOString();
          node.status = 'completed';
          node.wait = null;
          node.wakePending = false;
          const result = {
            resultId: `result-${randomUUID()}`,
            runId: run.runId,
            nodeId: node.nodeId,
            nodeRevision: node.nodeRevision,
            participantId: turn.participantId,
            attempt: turn.attempt,
            turnId: turn.turnId,
            inputSnapshot: clone(turn.inputSnapshot),
            body: clone(authorized.body ?? null),
            status: 'accepted',
            acceptedAt: new Date(this.now()).toISOString(),
          };
          run.results.push(result);
          turn.resultId = result.resultId;
          const delivery = appendInbox(state, {
            kind: 'turn_result',
            sender: turn.participantId,
            recipient: run.initiatorId,
            resultId: result.resultId,
            body: '',
          });
          result.resultMessageId = delivery.messageId;
          run.status = 'active';
          run.blocked = null;
          scheduler.blocked = null;
          scheduler.noProgressSince = null;
        }
        return {
          state,
          events: [{
            type: 'permission_authorized',
            approvalId: normalized.approvalId,
            decision: normalized.decision,
            turnId: turn.turnId,
          }],
          receipt: completed('authorize', normalized.requestId, {
            approvalId: normalized.approvalId,
            decision: normalized.decision,
            turnId: turn.turnId,
            resultId: turn.resultId || null,
            termination: clone(authorized.termination || null),
          }),
        };
      },
    );
    if (recoveryObservation && finalReceipt?.schemaVersion === 1) {
      await this.store.transact(request.runId, {}, (state) => {
        const scheduler = ensureSchedulerState(state.run);
        const intent = scheduler.authorizationIntents?.[normalized.approvalId];
        if (intent) {
          intent.receipt = clone(finalReceipt);
          intent.receiptRecoveredAt = new Date(this.now()).toISOString();
        }
        return { state, events: [] };
      });
    }
    return finalReceipt;
  }

  async #finalizeDeferredAuthorization({
    runId,
    normalized,
    authorized,
    authorizationDigest,
    idempotencyKey,
    managed,
  }) {
    // A replay returns the stored receipt without entering the updater.
    // Only the writer that consumed the approval may start the continuation.
    let consumedHere = false;
    const outcome = await this.store.transact(
      runId,
      { idempotencyKey, requestDigest: authorizationDigest },
      (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const currentPending = run.pendingApprovals?.[normalized.approvalId];
      const intent = scheduler.authorizationIntents[normalized.approvalId];
      const rejectAfterProvider = (message, details = null) => {
        const receipt = effectUnknown(
          'authorize',
          normalized.requestId,
          message,
          details,
        );
        if (intent) {
          intent.status = 'effect_unknown';
          intent.receipt = clone(receipt);
          intent.unknownReason = message;
          intent.failedAt = new Date(this.now()).toISOString();
          persistAuthorizationAcknowledgement(intent, authorized);
        }
        return {
          state,
          events: [{
            type: 'authorization_effect_unknown_after_provider',
            approvalId: normalized.approvalId,
            turnId: intent?.turnId || null,
          }],
          result: {
            ok: false,
            receipt,
          },
        };
      };
      if (
        !intent
        || intent.status !== 'dispatching'
        || intent.requestDigest !== authorizationDigest
      ) {
        return rejectAfterProvider(
          'provider continuation completed without the expected durable authorization intent',
          { approvalId: normalized.approvalId },
        );
      }
      if (!currentPending || currentPending.status === 'consumed') {
        return rejectAfterProvider(
          'permission approval changed after the provider continuation completed',
          { approvalId: normalized.approvalId, turnId: intent.turnId },
        );
      }
      const turn = run.turns.find((item) => item.turnId === currentPending.turnId);
      const node = turn ? nodeOf(run, turn.nodeId) : null;
      if (
        !turn
        || !node
        || currentPending.status !== 'pending'
        || cancellationCommitted(state, turn, node)
        || cancellationRequested(state, turn, node)
        || turn.status !== 'permission_required'
        || turn.nodeRevision !== currentPending.nodeRevision
        || node.nodeRevision !== currentPending.nodeRevision
        || currentPending.grantVersion !== (node.grantVersion || 1)
      ) {
        return rejectAfterProvider(
          'permission approval no longer matches the current turn, node, or grant after the provider effect',
          { approvalId: normalized.approvalId, turnId: intent.turnId },
        );
      }

      const pendingSiblings = pendingApprovalsForTurn(run, turn.turnId).filter(
        (approval) => approval.approvalId !== normalized.approvalId,
      );
      if (pendingSiblings.length > 0) {
        return siblingContinuationConflict({
          state,
          run,
          scheduler,
          turn,
          node,
          currentPending,
          intent,
          normalized,
          authorized,
          siblings: pendingSiblings,
          now: this.now,
        });
      }
      const decidedAt = new Date(this.now()).toISOString();
      intent.status = 'completed';
      intent.completedAt = decidedAt;
      intent.termination = clone(authorized.termination || null);
      intent.permissionDenials = clone(authorized.permissionDenials || []);
      persistAuthorizationAcknowledgement(intent, authorized);
      releaseTurnSlot(run, turn);
      currentPending.status = 'consumed';
      currentPending.authorizationStatus = 'completed';
      currentPending.usedAt = decidedAt;
      run.approvals = {
        ...(run.approvals || {}),
        [normalized.approvalId]: {
          approvalId: normalized.approvalId,
          decision: normalized.decision,
          decidedAt,
          turnId: turn.turnId,
          nodeId: node.nodeId,
          userId: currentPending.userId,
          officialRequestId: currentPending.officialRequestId,
          actionDigest: currentPending.actionDigest,
          grantVersion: currentPending.grantVersion,
          expiresAt: currentPending.expiresAt,
          usedAt: decidedAt,
          continuation: clone(authorized.evidence || null),
          termination: clone(authorized.termination || null),
        },
      };
      turn.status = 'active';
      turn.permissionStatus = 'consumed';
      turn.permissionDecision = normalized.decision;
      turn.permissionEvidence = clone(authorized.evidence || null);
      turn.permissionTermination = clone(authorized.termination || null);
      node.status = 'running';
      node.wait = null;
      run.status = 'active';
      run.blocked = null;
      scheduler.blocked = null;
      scheduler.noProgressSince = null;
      if (turn.sessionKey) {
        scheduler.executionSlots[turn.sessionKey] = turn.turnId;
      }
      // Commit the provider decision with consumption. Capture or initiator
      // processing may still be interrupted before its own receipt is durable.
      consumedHere = true;
      intent.receipt = completed('authorize', normalized.requestId, {
        approvalId: normalized.approvalId,
        decision: normalized.decision,
        turnId: turn.turnId,
        termination: clone(intent.termination),
        resultId: null,
        artifactId: null,
        continuationStatus: 'pending',
      });
      intent.deferredContinuation = {
        version: 1,
        managed: Boolean(managed),
        idempotencyKey,
        body: clone(authorized.body ?? null),
        claim: null,
      };
      return {
        state,
        events: [{
          type: 'permission_authorized',
          approvalId: normalized.approvalId,
          decision: normalized.decision,
          turnId: turn.turnId,
        }],
        receipt: intent.receipt,
      };
      },
    );
    return consumedHere
      ? { ok: true, turnId: outcome.details.turnId }
      : { ok: false, receipt: outcome.receipt || outcome };
  }

  async #claimDeferredContinuation(runId, approvalId, authorizationDigest) {
    const recovered = await this.store.recover(runId);
    const scheduler = ensureSchedulerState(recovered.state.run);
    const intent = scheduler.authorizationIntents?.[approvalId];
    if (
      !intent
      || intent.status !== 'completed'
      || intent.requestDigest !== authorizationDigest
      || intent.receipt?.details?.continuationStatus !== 'pending'
    ) {
      return { ok: false, receipt: clone(intent?.receipt || null) };
    }
    const continuation = intent.deferredContinuation;
    if (
      !continuation
      || continuation.version !== 1
      || typeof continuation.idempotencyKey !== 'string'
      || !continuation.idempotencyKey
      || typeof continuation.managed !== 'boolean'
    ) {
      return { ok: false, receipt: clone(intent.receipt) };
    }
    const observedClaim = continuation.claim || null;
    if (await deferredContinuationClaimActive(observedClaim, this.now())) {
      return { ok: false, receipt: clone(intent.receipt) };
    }
    const ownerStartToken = await processStartTokenFor(process.pid).catch(() => null);
    const claim = {
      token: randomUUID(),
      owner: this.runnerId,
      ownerPid: process.pid,
      ownerStartToken: typeof ownerStartToken === 'string' ? ownerStartToken : null,
      leaseExpiresAt: new Date(
        this.now() + DEFERRED_CONTINUATION_LEASE_MS,
      ).toISOString(),
    };
    return this.store.transact(runId, {}, (state) => {
      const currentScheduler = ensureSchedulerState(state.run);
      const currentIntent =
        currentScheduler.authorizationIntents?.[approvalId];
      if (
        !currentIntent
        || currentIntent.status !== 'completed'
        || currentIntent.requestDigest !== authorizationDigest
        || currentIntent.receipt?.details?.continuationStatus !== 'pending'
        || !currentIntent.deferredContinuation
      ) {
        return {
          state,
          events: [],
          result: {
            ok: false,
            receipt: clone(currentIntent?.receipt || null),
          },
        };
      }
      const currentClaim = currentIntent.deferredContinuation.claim || null;
      if (
        (currentClaim?.token || null) !== (observedClaim?.token || null)
        || (currentClaim?.owner || null) !== (observedClaim?.owner || null)
      ) {
        return {
          state,
          events: [],
          result: { ok: false, receipt: clone(currentIntent.receipt) },
        };
      }
      currentIntent.deferredContinuation.claim = clone(claim);
      return {
        state,
        events: [],
        result: { ok: true, claim: clone(claim) },
      };
    });
  }

  async #releaseDeferredContinuationClaim(runId, approvalId, claimToken) {
    await this.store.transact(runId, {}, (state) => {
      const intent =
        ensureSchedulerState(state.run).authorizationIntents?.[approvalId];
      if (intent?.deferredContinuation?.claim?.token === claimToken) {
        intent.deferredContinuation.claim = null;
      }
      return { state, events: [] };
    }).catch(() => {});
  }

  async #resumeStagedWorktreeCapture(runId, prepared, state) {
    if (
      !this.worktreeManager
      || typeof this.worktreeManager.captureTurnOutput !== 'function'
      || typeof this.worktreeManager.verifyArtifact !== 'function'
    ) {
      const failure = {
        code: 'worktree_manager_unavailable',
        message: 'worktree proposal requires a production worktree manager with durable capture',
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
    let facts;
    let capability;
    try {
      facts = this.store.turnCaptureFacts(state, prepared.turn.turnId);
      capability = this.store.mintTurnCaptureCapability(
        state,
        prepared.turn.turnId,
      );
    } catch (error) {
      const failure = {
        code: error?.code || 'capture_stage_failed',
        message: error?.message || String(error),
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
    const captured = await this.worktreeManager.captureTurnOutput({ capability });
    if (!captured?.ok) {
      const failure = captured || {
        code: 'capture_failed',
        message: 'worktree capture returned no receipt',
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
    const verified = await this.worktreeManager.verifyArtifact({
      runId,
      artifactId: captured.artifactId,
    });
    if (!verified?.ok) {
      const failure = verified || {
        code: 'artifact_verification_failed',
        message: 'artifact verification returned no receipt',
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
    try {
      const receipt = await this.#acceptCapturedResult(runId, prepared, {
        ...captured,
        facts,
        verified,
      });
      return { ok: true, receipt, captured, verified };
    } catch (error) {
      const failure = {
        code: error?.code || 'capture_acceptance_failed',
        message: error?.message || String(error),
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
  }

  async #continueDeferredAuthorizedProposal({
    runId,
    normalized,
    authorizationDigest,
    idempotencyKey,
    state,
    turn,
    node,
    participant,
    authorized,
    managed,
    claimToken,
  }) {
    const run = state.run;
    const prepared = {
      controlRoot: run.controlRoot,
      node: clone(node),
      participant: clone(participant),
      turn: {
        turnId: turn.turnId,
        attempt: turn.attempt,
        nodeRevision: turn.nodeRevision,
      },
      sessionKey: turn.sessionHandleKey || turn.sessionKey,
      inputSnapshot: clone(turn.inputSnapshot),
    };
    const callRef = (
      authorized.evidence?.turn?.callRef
      || authorized.evidence?.callRef
      || turn.adapterCallRef
      || turn.callRef
      || null
    );
    if (managed) {
      if (turn.status === 'active') {
        const evidence = clone(authorized.evidence || {});
        evidence.turn = {
          ...(evidence.turn && typeof evidence.turn === 'object' ? evidence.turn : {}),
          turnId: turn.turnId,
          callRef,
        };
        await this.#recordInitiatorReply(runId, prepared, {
          kind: 'outcome',
          ok: true,
          status: 'completed',
          outcome: 'propose',
          body: clone(authorized.body ?? null),
          callRef,
          evidence,
        }, null);
      }
      await this.#applyInitiatorAction(runId);
      return this.#recordDeferredAuthorizationReceipt({
        runId,
        normalized,
        authorizationDigest,
        idempotencyKey,
        managed: true,
        claimToken,
      });
    }

    const body = authorized.body;
    const hasRelayMessage = (
      body
      && typeof body === 'object'
      && !Array.isArray(body)
      && Object.hasOwn(body, 'relayMessage')
    );
    const adapterResult = {
      kind: 'outcome',
      ok: true,
      status: 'completed',
      outcome: 'propose',
      body: clone(hasRelayMessage ? (body.result ?? null) : (body ?? null)),
      ...(hasRelayMessage ? { relayMessage: clone(body.relayMessage) } : {}),
      callRef,
      evidence: clone(authorized.evidence || null),
    };
    let captured;
    if (turn.status === 'active') {
      captured = await this.#captureWorktreeProposal(
        runId,
        prepared,
        adapterResult,
        null,
      );
    } else if (turn.status === 'capturing') {
      captured = await this.#resumeStagedWorktreeCapture(
        runId,
        prepared,
        state,
      );
    } else {
      const result = run.results?.find(
        (item) => item.resultId === turn.resultId || item.turnId === turn.turnId,
      ) || null;
      if (turn.status === 'completed' && result?.status === 'accepted') {
        captured = {
          ok: true,
          captured: { artifactId: result.artifactId || turn.artifactId || null },
          receipt: {
            details: { artifactId: result.artifactId || turn.artifactId || null },
          },
        };
      } else if (turn.status === 'failed' || result?.status === 'failed') {
        captured = {
          ok: false,
          failure: clone(
            turn.failure
              || result?.failure
              || {
                code: 'capture_failed',
                message: 'durable capture previously failed',
              },
          ),
        };
      } else {
        captured = {
          ok: false,
          failure: {
            code: 'capture_failed',
            message: 'worktree capture continuation no longer matches the active turn',
          },
        };
      }
    }
    return this.#recordDeferredAuthorizationReceipt({
      runId,
      normalized,
      authorizationDigest,
      idempotencyKey,
      claimToken,
      capture: captured.ok
        ? {
            ok: true,
            artifactId: captured.captured?.artifactId
              || captured.receipt?.details?.artifactId
              || null,
          }
        : captured.failure,
    });
  }

  async #resumeDeferredAuthorizedProposal({
    runId,
    normalized,
    authorizationDigest,
  }) {
    const claim = await this.#claimDeferredContinuation(
      runId,
      normalized.approvalId,
      authorizationDigest,
    );
    if (!claim?.ok) {
      return claim?.receipt
        ? clone(claim.receipt)
        : rejected(
            'authorize',
            'permission_recovery_mismatch',
            'durable authorization continuation is unavailable',
            normalized.requestId,
          );
    }
    const claimToken = claim.claim.token;
    let finished = false;
    try {
      const recovered = await this.store.recover(runId);
      const state = recovered.state;
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const intent =
        scheduler.authorizationIntents?.[normalized.approvalId];
      if (
        !intent
        || intent.status !== 'completed'
        || intent.requestDigest !== authorizationDigest
        || intent.receipt?.details?.continuationStatus !== 'pending'
        || intent.deferredContinuation?.claim?.token !== claimToken
      ) {
        return clone(intent?.receipt || rejected(
          'authorize',
          'permission_recovery_mismatch',
          'durable authorization continuation changed before recovery',
          normalized.requestId,
        ));
      }
      const continuation = intent.deferredContinuation;
      const turn = run.turns?.find((item) => item.turnId === intent.turnId) || null;
      const node = turn ? nodeOf(run, turn.nodeId) : null;
      const participant = node ? participantOf(run, node.participantId) : null;
      if (!turn || !node || !participant) {
        return effectUnknown(
          'authorize',
          normalized.requestId,
          'authorized proposal lost its current turn, node, or participant',
          { approvalId: normalized.approvalId, turnId: intent.turnId },
        );
      }
      const managed = (
        turn.purpose === 'initiator'
        || node.nodeId === run.managedInitiator?.node?.nodeId
      );
      if (
        continuation.managed !== managed
        || (!managed && !writesTaskTree(run, node))
      ) {
        return effectUnknown(
          'authorize',
          normalized.requestId,
          'durable authorization continuation no longer matches the current turn',
          { approvalId: normalized.approvalId, turnId: turn.turnId },
        );
      }
      const authorized = {
        ok: true,
        outcome: 'propose',
        body: clone(continuation.body ?? null),
        evidence: clone(
          run.approvals?.[normalized.approvalId]?.continuation
            ?? turn.permissionEvidence
            ?? null,
        ),
        termination: clone(intent.termination || null),
        permissionDenials: clone(intent.permissionDenials || []),
      };
      const result = await this.#continueDeferredAuthorizedProposal({
        runId,
        normalized,
        authorizationDigest,
        idempotencyKey: continuation.idempotencyKey,
        state,
        turn,
        node,
        participant,
        authorized,
        managed,
        claimToken,
      });
      finished = result?.status === COLLAB_STATUSES.COMPLETED
        && result?.details?.continuationStatus !== 'pending';
      return result;
    } finally {
      if (!finished) {
        await this.#releaseDeferredContinuationClaim(
          runId,
          normalized.approvalId,
          claimToken,
        );
      }
    }
  }

  async #recordDeferredAuthorizationReceipt({
    runId,
    normalized,
    authorizationDigest,
    idempotencyKey,
    capture = null,
    managed = false,
    claimToken,
  }) {
    return this.store.transact(
      runId,
      { idempotencyKey: idempotencyKey + ':continuation', requestDigest: authorizationDigest },
      (state) => {
        const run = state.run;
        const scheduler = ensureSchedulerState(run);
        const intent = scheduler.authorizationIntents[normalized.approvalId];
        if (!intent || intent.status !== 'completed' || intent.requestDigest !== authorizationDigest) {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: effectUnknown(
                'authorize',
                normalized.requestId,
                'authorization continuation did not commit the expected provider receipt',
                {
                  approvalId: normalized.approvalId,
                  turnId: intent?.turnId || null,
                },
              ),
            },
          };
        }
        if (
          !claimToken
          || intent.deferredContinuation?.claim?.token !== claimToken
        ) {
          return {
            state,
            events: [],
            result: {
              ok: false,
              receipt: effectUnknown(
                'authorize',
                normalized.requestId,
                'authorization continuation claim changed before receipt persistence',
                {
                  approvalId: normalized.approvalId,
                  turnId: intent.turnId,
                },
              ),
            },
          };
        }
        const turn = run.turns.find((item) => item.turnId === intent.turnId) || null;
        const result = turn
          ? run.results.find((item) => item.resultId === turn.resultId) || null
          : null;
        const accepted = result?.status === 'accepted' ? result : null;
        const receipt = completed('authorize', normalized.requestId, {
          approvalId: normalized.approvalId,
          decision: normalized.decision,
          turnId: intent.turnId,
          resultId: result?.resultId || turn?.resultId || null,
          artifactId: accepted?.artifactId || null,
          termination: clone(intent.termination || null),
          ...(capture
            ? {
                capture: capture.ok
                  ? {
                      ok: true,
                      artifactId: capture.artifactId || accepted?.artifactId || null,
                    }
                  : {
                      ok: false,
                      code: capture.code || 'capture_failed',
                      message: capture.message || 'worktree capture failed',
                    },
              }
            : {}),
          ...(managed
            ? {
                managedInitiator: {
                  action: turn?.initiatorAction?.action || null,
                  receipt: clone(turn?.initiatorReceipt || null),
                },
              }
            : {}),
        });
        intent.receipt = clone(receipt);
        delete intent.deferredContinuation;
        return {
          state,
          events: [{
            type: 'authorization_completed',
            approvalId: normalized.approvalId,
            turnId: intent.turnId,
            resultId: receipt.details.resultId,
            captureOk: capture?.ok ?? null,
          }],
          receipt,
        };
      },
    );
  }

  async #completeDeferredAuthorizedProposal({
    runId,
    normalized,
    authorized,
    authorizationDigest,
    idempotencyKey,
    managed,
  }) {
    const finalized = await this.#finalizeDeferredAuthorization({
      runId,
      normalized,
      authorized,
      authorizationDigest,
      idempotencyKey,
      managed,
    });
    if (!finalized.ok) {
      if (
        finalized.receipt?.status === COLLAB_STATUSES.COMPLETED
        && finalized.receipt.details?.continuationStatus === 'pending'
      ) {
        return this.#resumeDeferredAuthorizedProposal({
          runId,
          normalized,
          authorizationDigest,
        });
      }
      return finalized.receipt;
    }
    return this.#resumeDeferredAuthorizedProposal({
      runId,
      normalized,
      authorizationDigest,
    });
  }

  run(runId) {
    const previous = this.runChains.get(runId) || Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(() => this.#runLoop(runId));
    this.runChains.set(runId, current);
    current
      .finally(() => {
        if (this.runChains.get(runId) === current) {
          this.runChains.delete(runId);
        }
      })
      .catch(() => {});
    return current;
  }

  async #runLoop(runId) {
    await this.#reconcileOrphanedTurns(runId);
    const maxTurns = Math.max(1, this.limits.maxTurns);
    const maxConcurrent = Math.max(1, this.limits.maxConcurrent);
    const cancellationHit = (state) => (
      cancellationCommitted(state)
      || cancellationRequested(state)
      || (state.run.turns || []).some((turn) => turn.status === 'cancelling')
      || (state.run.nodes || []).some((node) => node.status === 'cancelling')
    );
    for (let iteration = 0; iteration < maxTurns + 2; iteration += 1) {
      await this.#applyInitiatorAction(runId);
      const recovered = await this.store.recover(runId);
      const run = recovered.state.run;
      const scheduler = ensureSchedulerState(run);
      if (cancellationCommitted(recovered.state) || ['completed', 'preparing'].includes(run.status)) {
        return clone(run);
      }
      if (cancellationRequested(recovered.state)) return clone(run);
      if (scheduler.blocked?.code === 'effect_unknown') {
        run.status = 'blocked';
        run.blocked = clone(scheduler.blocked);
        return clone(run);
      }
      if (scheduler.blocked?.code === 'stale_claim_generation') {
        run.status = 'blocked';
        run.blocked = clone(scheduler.blocked);
        return clone(run);
      }
      if (scheduler.blocked) {
        run.status = 'blocked';
        run.blocked = clone(scheduler.blocked);
        return blockedResult(scheduler.blocked);
      }
      const integration = this.onResultAccepted && run.results.find((result) => (
        result.status === 'accepted'
        && result.body?.integration === true
        && result.inputSnapshot?.planRevision === run.planRevision
        && !run.candidates.some((candidate) => candidate.integrationResultId === result.resultId)
      ));
      if (integration) {
        const resolved = await this.onResultAccepted({
          runId,
          nodeId: integration.nodeId,
          turnId: integration.turnId,
          resultId: integration.resultId,
        }).catch((error) => ({
          integration: { ok: false, code: error?.code, message: error?.message || String(error) },
        }));
        if (resolved?.integration?.ok) continue;
        const current = await this.store.transact(runId, {}, (state) => {
          if (state.run.planRevision !== run.planRevision || state.cancelling) {
            return { state, events: [] };
          }
          const failure = resolved?.integration;
          const blocked = setBlocked(
            state.run,
            failure?.code || 'integration_freeze_failed',
            failure?.message || 'the accepted integration result could not be frozen',
            { continueCondition: 'review the integration result and resume the run', now: this.now() },
          );
          return { state, events: [{ type: 'run_blocked', code: blocked.code }] };
        });
        if (current.run.blocked) return blockedResult(current.run.blocked);
        continue;
      }
      const controlNode = run.managedInitiator?.node;
      const controlReady = controlNode
        && ['pending', 'waiting'].includes(controlNode.status)
        && managedInitiatorInput(run)?.pending;
      const activeSlots = Object.values(scheduler.executionSlots).filter(Boolean).length;
      if (allNodesComplete(run) && !controlReady && activeSlots === 0) {
        const awaitingAcceptance = awaitingRelayAcceptance(recovered.state);
        const status = awaitingAcceptance ? 'active' : controlNode ? 'awaiting_confirmation' : 'completed';
        if (run.status !== status || run.blocked) {
          const updated = await this.store.transact(runId, {}, (state) => {
            if (state.cancelling || ['cancelled', 'completed'].includes(state.run.status)) {
              return { state, events: [] };
            }
            if (state.run.planRevision !== run.planRevision || !allNodesComplete(state.run)) {
              return { state, events: [] };
            }
            state.run.status = status;
            state.run.blocked = null;
            ensureSchedulerState(state.run).blocked = null;
            return {
              state,
              events: [{ type: status === 'completed' ? 'run_completed' : 'candidate_awaiting_relay_acceptance' }],
            };
          });
          return clone(updated.run);
        }
        return clone(run);
      }

      const available = Math.max(0, Math.min(maxConcurrent - activeSlots, maxTurns - scheduler.turnCounter));
      const usedSessions = new Set(Object.entries(scheduler.executionSlots)
        .filter(([, turnId]) => !!turnId)
        .map(([sessionKey]) => sessionKey));
      const ready = [];
      if (available > 0) {
        const nodes = controlReady ? [controlNode, ...run.nodes] : run.nodes;
        for (const node of nodes) {
          if (node !== controlNode && !isNodeReady(run, node)) continue;
          const participant = participantOf(run, node.participantId);
          if (!participant) continue;
          const sessionKey = sessionKeyOf(participant);
          if (usedSessions.has(sessionKey)) continue;
          usedSessions.add(sessionKey);
          ready.push(node);
          if (ready.length >= available) break;
        }
      }

      if (ready.length === 0) {
        if (activeSlots > 0) return clone(run);
        const waiting = waitingNodes(run);
        const outstanding = (run.nodes || []).filter((node) => (
          !['completed', 'failed', 'cancelled', 'invalidated'].includes(node.status)
        ));
        if (scheduler.turnCounter >= maxTurns && (outstanding.length || controlReady)) {
          const blocked = setBlocked(
            run,
            'turn_budget_exhausted',
            `turn budget ${maxTurns} is exhausted while work remains`,
            {
              continueCondition: 'resume with a larger turn budget after reviewing progress',
              now: this.now(),
            },
          );
          const current = await this.store.transact(runId, {}, (state) => {
            if (cancellationHit(state)) return { state, events: [] };
            state.run.status = 'blocked';
            state.run.blocked = clone(blocked);
            ensureSchedulerState(state.run).blocked = clone(blocked);
            return {
              state,
              events: [{ type: 'run_blocked', code: blocked.code }],
            };
          });
          if (cancellationHit(current)) return clone(current.run);
          return blockedResult(blocked);
        }
        if (waiting.length) {
          const waitingOn = waiting.map((node) => node.participantId);
          const mutual = waiting.length > 1 && waiting.every((node) => (
            (node.wait?.waitingOn || []).some((target) => waitingOn.includes(target))
          ));
          const sinceMs = scheduler.noProgressSince ? Date.parse(scheduler.noProgressSince) : this.now();
          const elapsed = this.now() - sinceMs;
          if (elapsed >= this.limits.noProgressMs) {
            const code = mutual ? 'mutual_wait' : 'no_progress';
            const blocked = setBlocked(
              run,
              code,
              mutual
                ? `participants are waiting on each other: ${waitingOn.sort().join(', ')}`
                : `no participant made progress for ${elapsed}ms`,
              {
                waitingOn,
                continueCondition: 'send a relevant message, revise the plan, resume, cancel, or raise the no-progress budget',
                now: this.now(),
              },
            );
            const current = await this.store.transact(runId, {}, (state) => {
              if (cancellationHit(state)) return { state, events: [] };
              state.run.status = 'blocked';
              state.run.blocked = clone(blocked);
              ensureSchedulerState(state.run).blocked = clone(blocked);
              return {
                state,
                events: [{ type: 'run_blocked', code: blocked.code }],
              };
            });
            if (cancellationHit(current)) return clone(current.run);
            return blockedResult(blocked);
          }
          const waitingState = await this.store.transact(runId, {}, (state) => {
            if (cancellationHit(state)) return { state, events: [] };
            state.run.status = 'waiting';
            state.run.blocked = null;
            ensureSchedulerState(state.run).blocked = null;
            return {
              state,
              events: [{ type: 'run_waiting', waitingOn }],
            };
          });
          return clone(waitingState.run);
        }
        const cancelled = run.nodes.filter((node) => node.status === 'cancelled');
        const exhausted = scheduler.turnCounter >= maxTurns;
        const blocked = cancelled.length
          ? setBlocked(run, 'required_node_cancelled', 'the current plan still requires cancelled nodes', {
              waitingOn: cancelled.map((node) => node.nodeId),
              continueCondition: 'revise the plan to replace or remove cancelled nodes, or cancel the run',
              now: this.now(),
            })
          : setBlocked(
              run,
              exhausted ? 'turn_budget_exhausted' : 'no_runnable_nodes',
              exhausted
                ? `turn budget ${maxTurns} is exhausted`
                : 'no node is runnable with the current dependencies and grants',
              {
                continueCondition: 'revise the plan, resume a paused node, or cancel the run',
                now: this.now(),
              },
            );
        const current = await this.store.transact(runId, {}, (state) => {
          if (cancellationHit(state) || state.run.planRevision !== run.planRevision) {
            return { state, events: [] };
          }
          state.run.status = 'blocked';
          state.run.blocked = clone(blocked);
          ensureSchedulerState(state.run).blocked = clone(blocked);
          return {
            state,
            events: [{ type: 'run_blocked', code: blocked.code }],
          };
        });
        if (cancellationHit(current) || current.run.planRevision !== run.planRevision) return clone(current.run);
        return blockedResult(blocked);
      }

      for (const node of ready) {
        const participant = participantOf(run, node.participantId);
        const selection = participant
          ? await this.#selectAdapter(participant, { node })
          : {
              ok: false,
              code: COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
              message: `node ${node.nodeId} has no bound participant`,
            };
        if (!selection.ok) {
          const blocked = await this.#blockAdapterUnavailable(
            runId,
            node.nodeId,
            participant,
            selection,
          );
          return blockedResult(blocked);
        }
      }
      const dispatchResults = await Promise.all(
        ready.map((node) => this.#dispatchNode(runId, node.nodeId)),
      );
      const trustedStateFailure = dispatchResults.find(
        (result) => result?.trustedStateBlocked,
      );
      if (trustedStateFailure) {
        return blockedResult(trustedStateFailure.trustedStateBlocked);
      }
    }
    const recovered = await this.store.recover(runId);
    const blocked = setBlocked(
      recovered.state.run,
      'turn_budget_exhausted',
      `turn budget ${maxTurns} is exhausted`,
      {
        continueCondition: 'resume with reviewed authorization and a larger turn budget',
        now: this.now(),
      },
    );
    const current = await this.store.transact(runId, {}, (state) => {
      if (cancellationHit(state)) return { state, events: [] };
      state.run.status = 'blocked';
      state.run.blocked = clone(blocked);
      ensureSchedulerState(state.run).blocked = clone(blocked);
      return {
        state,
        events: [{ type: 'run_blocked', code: blocked.code }],
      };
    });
    if (cancellationHit(current)) return clone(current.run);
    return blockedResult(blocked);
  }

  async resume(runId, {
    nodeId = null,
    requestId = null,
    identity: suppliedIdentity = null,
  } = {}) {
    let recovered = await this.store.recover(runId);
    let run = recovered.state.run;
    const identity = suppliedIdentity || identityFor(run, run.initiatorId);
    const validated = validateCollabRequest(
      {
        root: run.controlRoot,
        action: 'resume',
        runId,
        ...(nodeId ? { nodeId } : {}),
        requestId: requestId || `resume-${randomUUID()}`,
      },
      contextFor(recovered.state, identity),
    );
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const blockedByCancellation = (state) => {
      if (cancellationCommitted(state)) {
        return blockedResult({
          code: 'run_cancelled',
          message: 'a cancelled run cannot resume without a new run and binding',
          waitingOn: [],
          continueCondition: 'start a new run instead of reactivating the settled binding',
        });
      }
      if (cancellationRequested(state)) {
        return blockedResult({
          code: 'run_cancelled',
          message: 'run cancellation is in progress',
          continueCondition: 'wait for cancellation or retry cancel with its original requestId',
        });
      }
      return null;
    };
    const initiallyBlocked = blockedByCancellation(recovered.state);
    if (initiallyBlocked) return initiallyBlocked;
    await this.#reconcileOrphanedTurns(runId);
    recovered = await this.store.recover(runId);
    run = recovered.state.run;
    const blocked = blockedByCancellation(recovered.state);
    if (blocked) return blocked;
    ensureSchedulerState(run);
    const committedTurns = (run.turns || []).filter((turn) => {
      if (nodeId && turn.nodeId !== nodeId) return false;
      if (!terminalResultForTurn(run, turn)) return false;
      const node = nodeOf(run, turn.nodeId);
      return (
        turn.status !== 'completed'
        || (
          node?.nodeRevision === turn.nodeRevision
          && node.status !== 'completed'
        )
      );
    });
    if (committedTurns.length > 0) {
      const blockedDuringRepair = await this.store.transact(runId, {}, (state) => {
        const blocked = blockedByCancellation(state);
        if (blocked) return { state, result: blocked };
        const repaired = reconcileCommittedTurnResults(state.run, { nodeId });
        return {
          state,
          events: repaired.length
            ? [{ type: 'accepted_turns_reconciled', turnIds: repaired }]
            : [],
          result: null,
        };
      });
      if (blockedDuringRepair) return blockedDuringRepair;
      recovered = await this.store.recover(runId);
      run = recovered.state.run;
      ensureSchedulerState(run);
    }
    const unknownTurns = run.turns.filter((turn) => (
      turn.status === 'effect_unknown'
      && (!nodeId || turn.nodeId === nodeId)
    ));
    if (!unknownTurns.length) {
      const blockedBeforeResume = await this.store.transact(runId, {}, (state) => {
        const blocked = blockedByCancellation(state);
        if (blocked) return { state, result: blocked };
        const scheduler = ensureSchedulerState(state.run);
        const initiator = state.run.managedInitiator;
        if (
          initiator?.node.status === 'failed'
          && (!nodeId || nodeId === initiator.node.nodeId)
          && ['initiator_reply_invalid', 'initiator_action_rejected'].includes(scheduler.blocked?.code)
        ) {
          initiator.node.status = 'pending';
          initiator.seenCandidateId = null;
        }
        for (const node of state.run.nodes || []) {
          const terminatedCancellation = state.run.turns.some((turn) => (
            turn.nodeId === node.nodeId
            && turn.status === 'cancelled'
            && ['terminated', 'isolated'].includes(turn.terminationEvidence?.status)
          ));
          if (
            (!nodeId || node.nodeId === nodeId)
            && (
              ['blocked', 'waiting', 'effect_unknown', 'failed'].includes(node.status)
              || (node.status === 'cancelled' && terminatedCancellation)
            )
          ) {
            node.status = 'pending';
            node.wait = null;
            node.wakePending = false;
          }
        }
        scheduler.blocked = null;
        scheduler.noProgressSince = new Date(this.now()).toISOString();
        state.run.blocked = null;
        state.run.status = 'active';
        return {
          state,
          events: [{ type: 'run_resumed', nodeId }],
          result: null,
        };
      });
      return blockedBeforeResume || this.run(runId);
    }
    const evidence = [];
    for (const turn of unknownTurns) {
      const { node, participant } = recoveryContextFor(
        run,
        turn.nodeId,
        turn.nodeRevision,
      );
      if (!node || !participant) {
        return blockedResult({
          code: 'effect_unknown',
          message: `the unresolved turn ${turn.turnId} has no recoverable node or participant binding`,
          waitingOn: [turn.nodeId],
          continueCondition: 'restore the removed node and participant evidence before probing the turn',
        });
      }
      const adapter = this.#adapter(participant);
      const observedCallRef = this.runtime.observeTurnCallRef(adapter, turn, {
        runId,
        participantId: participant.participantId,
      });
      const candidateCallRef = observedCallRef.ok ? observedCallRef.callRef : null;
      const bound = await this.store.transact(runId, {}, (state) => {
        const blocked = blockedByCancellation(state);
        if (blocked) return { state, result: blocked };
        const scheduler = ensureSchedulerState(state.run);
        const current = state.run.turns.find((item) => item.turnId === turn.turnId);
        if (
          !current
          || current.status !== turn.status
          || current.cancelRequestedAt !== turn.cancelRequestedAt
        ) {
          return {
            state,
            result: {
              ok: false,
              message: 'turn changed while binding its probe callRef',
            },
          };
        }
        const binding = bindTurnCallRef(state.run, current, candidateCallRef);
        if (!binding.ok) return { state, result: binding };
        if (current.sessionKey) {
          scheduler.executionSlots[current.sessionKey] = current.turnId;
        }
        return { state, result: binding };
      });
      if (bound.status === COLLAB_STATUSES.COMPLETED) return bound;
      if (!bound?.ok || !bound.callRef) {
        return blockedResult({
          code: 'effect_unknown',
          message: bound?.message || 'the persisted turn has no exact callRef for probing',
          continueCondition: 'restore the original official call binding before resuming',
        });
      }
      const probe = await this.runtime.probeTurn(adapter, {
        ...turn,
        callRef: bound.callRef,
      }, {
        runId,
        participantId: participant.participantId,
      });
      evidence.push({ turn, probe });
      if (!['terminated', 'isolated'].includes(probe?.status)) {
        const blockedAfterProbe = await this.store.transact(runId, {}, (state) => {
          const blocked = blockedByCancellation(state);
          if (blocked) return { state, result: blocked };
          const current = state.run.turns.find((item) => item.turnId === turn.turnId);
          if (current?.status === turn.status) current.terminationEvidence = clone(probe || { status: 'unknown' });
          return {
            state,
            events: [{ type: 'effect_unknown_probe_unresolved', turnId: turn.turnId }],
            result: null,
          };
        });
        return blockedAfterProbe || clone(run);
      }
    }
    const blockedAfterProbe = await this.store.transact(runId, {}, (state) => {
      const blocked = blockedByCancellation(state);
      if (blocked) return { state, result: blocked };
      const resolvedTurns = evidence.map(({ turn: observed, probe }) => ({
        observed,
        probe,
        turn: state.run.turns.find((item) => item.turnId === observed.turnId),
        ...recoveryContextFor(
          state.run,
          observed.nodeId,
          observed.nodeRevision,
        ),
        intent: ensureSchedulerState(state.run).dispatchIntents.find(
          (item) => item.turnId === observed.turnId,
        ) || null,
      }));
      if (resolvedTurns.some(({ observed, probe, turn, node, intent }) => (
        !turn
        || node?.nodeRevision !== observed.nodeRevision
        || turn.status !== observed.status
        || turn.cancelRequestedAt !== observed.cancelRequestedAt
        || !nonEmptyString(probe.callRef)
        || probe.callRef !== turn.callRef
        || probe.evidence?.turnId !== turn.turnId
        || (
          intent?.callRef
          && intent.callRef !== turn.callRef
        )
      ))) {
        return {
          state,
          result: blockedResult({
            code: 'stale_turn',
            message: 'turn changed during the resume probe',
            continueCondition: 'refresh run status before retrying resume',
          }),
        };
      }
      const scheduler = ensureSchedulerState(state.run);
      const unreconciledCompletion = resolvedTurns.find(({ turn, probe }) => (
        ['completed', 'end_turn'].includes(
          String(probe?.evidence?.terminalStatus || '').toLowerCase(),
        )
        && !terminalResultForTurn(state.run, turn)
      ));
      if (unreconciledCompletion) {
        const {
          turn,
          node,
          probe,
          removedRecord,
        } = unreconciledCompletion;
        turn.status = 'effect_unknown';
        turn.terminationEvidence = clone(probe);
        turn.unknownReason =
          `official ${probe.evidence.terminalStatus} outcome has no captured result`;
        if (turn.sessionKey) {
          scheduler.executionSlots[turn.sessionKey] = turn.turnId;
        }
        if (node) {
          node.status = 'effect_unknown';
          node.wait = null;
        }
        if (removedRecord) {
          removedRecord.unknownReason = turn.unknownReason;
          removedRecord.probe = clone(probe);
        }
        const blockedValue = setBlocked(
          state.run,
          'effect_unknown',
          turn.unknownReason,
          {
            continueCondition: 'recover the exact official result or a verified isolation record before any new dispatch',
            now: this.now(),
          },
        );
        scheduler.blocked = clone(blockedValue);
        return {
          state,
          events: [{
            type: 'official_completion_without_result',
            turnId: turn.turnId,
            terminalStatus: probe.evidence.terminalStatus,
          }],
          result: { unreconciledCompletion: blockedValue },
        };
      }
      for (const {
        turn,
        node,
        probe,
        removedRecord,
      } of resolvedTurns) {
        turn.status = probe.status === 'terminated' ? 'cancelled' : 'isolated';
        turn.terminationEvidence = clone(probe);
        if (removedRecord) {
          removedRecord.resolution = {
            status: probe.status,
            turnId: turn.turnId,
            evidence: clone(probe),
            resolvedAt: new Date(this.now()).toISOString(),
          };
        } else if (node) {
          node.status = 'pending';
          node.wait = null;
          node.wakePending = false;
        }
        if (turn.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
      }
      scheduler.blocked = null;
      scheduler.noProgressSince = new Date(this.now()).toISOString();
      state.run.blocked = null;
      state.run.status = 'active';
      return {
        state,
        events: [{
          type: 'effect_unknown_resolved',
          evidence: evidence.map(({ turn, probe }) => ({ turnId: turn.turnId, probe: clone(probe) })),
        }],
        result: null,
      };
    });
    if (blockedAfterProbe?.unreconciledCompletion) {
      return blockedResult(blockedAfterProbe.unreconciledCompletion);
    }
    return blockedAfterProbe || this.run(runId);
  }

  async reconcileCancelledTurns(runId, {
    turnIds = null,
  } = {}) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    if (!cancellationCommitted(recovered.state)) {
      return blockedResult({
        code: 'run_not_cancelled',
        message: 'cancelled-turn reconciliation requires a committed cancellation',
      });
    }
    const selected = new Set(Array.isArray(turnIds) ? turnIds : []);
    const unresolved = run.turns.filter((turn) => {
      if (
        turn.status !== 'cancelled'
        || (selected.size > 0 && !selected.has(turn.turnId))
      ) {
        return false;
      }
      return !validTerminationProof(turn.terminationEvidence, {
        runId,
        turnId: turn.turnId,
        ...terminationProofContextFor(recovered.state, turn),
      });
    });
    if (unresolved.length === 0) {
      return { status: 'completed', evidence: [] };
    }

    const probes = [];
    for (const turn of unresolved) {
      const { node, participant } = recoveryContextFor(
        run,
        turn.nodeId,
        turn.nodeRevision,
      );
      if (!node || !participant) {
        return blockedResult({
          code: 'cancel_termination_unknown',
          message: `cancelled turn ${turn.turnId} has no recoverable node or participant binding`,
          waitingOn: [turn.nodeId],
          continueCondition: 'restore the removed node and participant evidence before retrying settlement',
        });
      }
      const adapter = this.#adapter(participant);
      const proofContext = terminationProofContextFor(
        recovered.state,
        turn,
      );
      const observed = this.runtime.observeTurnCallRef(adapter, turn, {
        runId,
        participantId: participant.participantId,
      });
      if (!observed.ok || !observed.callRef) {
        return blockedResult({
          code: 'cancel_termination_unknown',
          message: observed.message || `cancelled turn ${turn.turnId} has no exact callRef`,
          waitingOn: [turn.turnId],
          continueCondition: 'restore the original official call binding, then retry cancellation settlement',
        });
      }
      let probe;
      try {
        probe = await this.runtime.probeTurn(adapter, {
          ...turn,
          callRef: observed.callRef,
        }, {
          runId,
          participantId: participant.participantId,
        });
      } catch (error) {
        probe = {
          status: 'unknown',
          callRef: observed.callRef,
          message: error?.message || String(error),
          evidence: error?.evidence || null,
        };
      }
      const proof = buildTerminationProof(probe, {
        runId,
        turnId: turn.turnId,
        ...proofContext,
        adapterId: adapter?.adapterId || participant.adapterId || null,
      });
      if (!proof || probe.callRef !== observed.callRef) {
        return blockedResult({
          code: 'cancel_termination_unknown',
          message: probe?.message
            || `cancelled turn ${turn.turnId} still has no matching terminal evidence`,
          waitingOn: [turn.turnId],
          continueCondition: 'obtain a probe whose callRef and turnId match this cancelled turn, then retry',
          evidence: clone(probe || null),
        });
      }
      probes.push({
        turn,
        callRef: observed.callRef,
        proof,
        proofContext,
      });
    }

    const committed = await this.store.transact(runId, {}, (state) => {
      if (!cancellationCommitted(state)) {
        return {
          state,
          result: blockedResult({
            code: 'run_not_cancelled',
            message: 'cancelled-turn reconciliation lost its committed cancellation',
          }),
        };
      }
      for (const {
        turn,
        callRef,
        proof,
        proofContext,
      } of probes) {
        const current = state.run.turns.find((item) => item.turnId === turn.turnId);
        const currentContext = current
          ? terminationProofContextFor(state, current)
          : null;
        if (
          !current
          || current.status !== 'cancelled'
          || current.callRef !== callRef
          || currentContext?.dispatchIntent?.dispatchId
            !== proofContext.dispatchIntent?.dispatchId
          || currentContext?.cancelEffect?.generation
            !== proofContext.cancelEffect?.generation
        ) {
          return {
            state,
            result: blockedResult({
              code: 'stale_turn',
              message: `cancelled turn ${turn.turnId} changed while termination evidence was probed`,
              continueCondition: 'refresh run status before retrying cancellation settlement',
            }),
          };
        }
        if (validTerminationProof(current.terminationEvidence, {
          runId,
          turnId: turn.turnId,
          ...currentContext,
        })) {
          if (
            current.terminationEvidence.digest !== proof.digest
          ) {
            return {
              state,
              result: blockedResult({
                code: 'cancel_termination_conflict',
                message: `cancelled turn ${turn.turnId} already has different terminal evidence`,
                continueCondition: 'inspect the conflicting termination records and resolve them manually',
              }),
            };
          }
          continue;
        }
        if (!validTerminationProof(proof, {
          runId,
          turnId: turn.turnId,
          ...currentContext,
        })) {
          return {
            state,
            result: blockedResult({
              code: 'cancel_termination_conflict',
              message: `cancelled turn ${turn.turnId} proof does not match its current turn or effect`,
              continueCondition: 'refresh the current turn, dispatch, and cancellation effect before retrying',
            }),
          };
        }
        current.terminationEvidence = clone(proof);
        if (currentContext.cancelEffect) {
          current.cancelEffect = clone({
            version: 1,
            owner: currentContext.cancelEffect.owner,
            generation: currentContext.cancelEffect.generation,
            turnId: current.turnId,
            callRef: currentContext.cancelEffect.callRef,
            status: 'completed',
            completedAt: new Date(this.now()).toISOString(),
            terminalDigest: proof.digest,
          });
        }
        current.cancelProbeResolvedAt = new Date(this.now()).toISOString();
      }
      return {
        state,
        events: [{
          type: 'cancelled_turn_evidence_reconciled',
          turnIds: probes.map(({ turn }) => turn.turnId),
        }],
        result: {
          status: 'completed',
          evidence: probes.map(({ turn, proof }) => ({
            turnId: turn.turnId,
            proof: clone(proof),
          })),
        },
      };
    });
    return committed;
  }

  async resolveCancelEffect(runId, {
    turnId,
    effectGeneration,
    resolution,
    evidence = null,
    evidenceIdentifier = null,
    confirm = false,
    publicRequest = null,
    idempotencyKey = null,
  } = {}) {
    const publicMode = publicRequest?.action === 'resolve_cancel_effect';
    const publicReceipt = (result) => makeCollabReceipt({
      action: 'resolve_cancel_effect',
      status: result?.status === COLLAB_STATUSES.EFFECT_UNKNOWN
        ? COLLAB_STATUSES.EFFECT_UNKNOWN
        : result?.status === 'blocked'
          ? COLLAB_STATUSES.WAITING
          : COLLAB_STATUSES.COMPLETED,
      code: result?.code || result?.blocked?.code || null,
      message: result?.message || result?.blocked?.message || null,
      requestId: publicRequest?.requestId || null,
      details: result?.details || result || null,
    });
    const resultOrReceipt = (state, result, events = []) => (
      publicMode
        ? { state, events, receipt: publicReceipt(result) }
        : { state, events, result }
    );
    const immediateResult = (result) => (
      publicMode ? publicReceipt(result) : result
    );
    if (confirm !== true) {
      return immediateResult(blockedResult({
        code: 'cancel_effect_resolution_confirmation_required',
        message: 'manual cancellation-effect resolution requires confirm: true',
      }));
    }
    if (!['not_entered', 'terminated', 'isolated'].includes(resolution)) {
      return immediateResult(blockedResult({
        code: 'invalid_cancel_effect_resolution',
        message: 'resolution must be not_entered, terminated, or isolated',
      }));
    }
    if (
      !nonEmptyString(turnId)
      || !nonEmptyString(effectGeneration)
    ) {
      return immediateResult(blockedResult({
        code: 'invalid_cancel_effect_resolution',
        message: 'turnId and effectGeneration are required',
      }));
    }
    if (publicMode) {
      if (!idempotencyKey) {
        return rejected(
          'resolve_cancel_effect',
          'invalid_request',
          'resolve_cancel_effect requires a durable idempotency key',
          publicRequest.requestId,
        );
      }
      const recovered = await this.store.recover(runId);
      const prior = recovered.receipts.get(idempotencyKey);
      if (prior) {
        return prior.requestDigest === requestDigest(publicRequest)
          ? clone(prior.receipt)
          : rejected(
              'resolve_cancel_effect',
              COLLAB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              'resolve_cancel_effect idempotency key was reused with a different request',
              publicRequest.requestId,
            );
      }
    }
    const transactionOptions = publicMode
      ? { idempotencyKey, requestDigest: requestDigest(publicRequest) }
      : {};
    return this.store.transact(runId, transactionOptions, (state) => {
      const scheduler = ensureSchedulerState(state.run);
      const intent = cancelIntentForTurn(scheduler, runId, turnId);
      const currentTurn = state.run.turns.find((turn) => turn.turnId === turnId);
      const currentEffect = intent?.cancelEffects?.[turnId];
      if (
        !intent
        || !currentTurn
        || !currentEffect
        || currentEffect.generation !== effectGeneration
        || currentTurn.callRef !== currentEffect.callRef
      ) {
        return resultOrReceipt(
          state,
          blockedResult({
            code: 'stale_cancel_effect',
            message: 'cancellation effect changed before manual resolution',
          }),
        );
      }
      if (!validCancelEffect(currentEffect, {
        turnId,
        callRef: currentTurn.callRef,
      })) {
        return resultOrReceipt(
          state,
          blockedResult({
            code: 'cancel_effect_corrupt',
            message: 'cancellation effect identity is corrupt',
          }),
        );
      }
      const resolutions = (
        intent.manualResolutions
        && typeof intent.manualResolutions === 'object'
        && !Array.isArray(intent.manualResolutions)
      ) ? intent.manualResolutions : {};
      intent.manualResolutions = resolutions;
      const prior = Array.isArray(resolutions[turnId]) ? resolutions[turnId] : [];
      const duplicate = prior.find((item) => (
        item.effectGeneration === effectGeneration
        && item.resolution === resolution
        && item.evidenceIdentifier === evidenceIdentifier
      ));
      if (duplicate) {
        return resultOrReceipt(state, {
            status: COLLAB_STATUSES.EFFECT_UNKNOWN,
            code: 'cancel_effect_manual_resolution_recorded',
            details: {
              runId,
              turnId,
              effectGeneration,
              resolution,
              replayed: true,
            },
          });
      }
      const at = new Date(this.now()).toISOString();
      let proof = null;
      if (resolution === 'not_entered') {
        if (!nonEmptyString(evidenceIdentifier)) {
          return resultOrReceipt(
            state,
            blockedResult({
              code: 'cancel_effect_resolution_evidence_required',
              message: 'not_entered resolution requires an evidenceIdentifier',
            }),
          );
        }
        delete intent.cancelEffects[turnId];
        currentTurn.status = 'cancelling';
        currentTurn.manualCancelResolution = {
          effectGeneration,
          resolution,
          evidenceIdentifier,
          at,
        };
        const currentNode = nodeOf(state.run, currentTurn.nodeId);
        if (currentNode) currentNode.status = 'cancelling';
      } else {
        const terminalStatus = terminalStatusValue(
          evidence?.terminalStatus,
          resolution,
        );
        const identifier = evidenceIdentifier || evidence?.identifier;
        const source = evidence?.source === 'process' ? 'process' : 'provider';
        if (!terminalStatus || !nonEmptyString(identifier)) {
          return resultOrReceipt(
            state,
            blockedResult({
              code: 'cancel_effect_resolution_evidence_required',
              message: 'terminal manual resolution requires terminalStatus, source, and identifier evidence',
            }),
          );
        }
        const context = terminationProofContextFor(state, currentTurn);
        proof = buildTerminationProof({
          status: resolution,
          callRef: currentTurn.callRef,
          reason: nonEmptyString(evidence?.reason)
            ? evidence.reason
            : `manual ${resolution} resolution`,
          evidence: {
            turnId,
            terminalStatus,
            terminalSource: source,
            terminalIdentifier: identifier,
          },
          ...(resolution === 'terminated'
            ? {
                termination: {
                  exited: true,
                  source,
                  terminalStatus,
                  processIdentifier: evidence?.processIdentifier || null,
                  reason: evidence?.reason || `manual ${resolution} resolution`,
                },
              }
            : {
                isolationEvidence: {
                  source,
                  terminalStatus,
                  isolationIdentifier: identifier,
                  reason: evidence?.reason || `manual ${resolution} resolution`,
                },
              }),
        }, {
          runId,
          turnId,
          ...context,
          adapterId: evidence?.adapterId || null,
        });
        if (!proof) {
          return resultOrReceipt(
            state,
            blockedResult({
              code: 'cancel_effect_resolution_evidence_invalid',
              message: 'manual terminal evidence does not match the current turn and cancellation effect',
            }),
          );
        }
        currentTurn.manualTerminationEvidence = clone(proof);
        currentEffect.status = 'manual_resolved';
        currentEffect.updatedAt = at;
        currentEffect.manualResolutionDigest = proof.digest;
      }
      resolutions[turnId] = [
        ...prior,
        {
          version: 1,
          effectGeneration,
          resolution,
          evidenceIdentifier: evidenceIdentifier || evidence?.identifier || null,
          ...(proof ? { proofDigest: proof.digest } : {}),
          at,
        },
      ];
      return resultOrReceipt(
        state,
        {
          status: COLLAB_STATUSES.EFFECT_UNKNOWN,
          code: 'cancel_effect_manual_resolution_recorded',
          details: {
            runId,
            turnId,
            effectGeneration,
            resolution,
            nextAction: resolution === 'not_entered'
              ? 'retry the original cancel requestId to enter the adapter effect'
              : 'retry the original cancel requestId to commit the manual terminal proof',
          },
        },
        [{
          type: 'cancel_effect_manual_resolved',
          turnId,
          effectGeneration,
          resolution,
        }],
      );
    });
  }

  async cancel(runId, {
    nodeId = null,
    requestId = null,
    identity: suppliedIdentity = null,
  } = {}) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    ensureSchedulerState(run);
    const identity = suppliedIdentity || identityFor(run, run.initiatorId);
    const normalizedRequest = {
      root: run.controlRoot,
      action: 'cancel',
      runId,
      ...(nodeId ? { nodeId } : {}),
      requestId: requestId || `cancel-${randomUUID()}`,
    };
    const validated = validateCollabRequest(normalizedRequest, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const idempotencyKey = validated.details.idempotencyKey;
    const cancelDigest = requestDigest(validated.details.request);
    const commitOptions = {
      idempotencyKey,
      requestDigest: cancelDigest,
    };
    const receipt = completed('cancel', validated.details.request.requestId, {
      runId,
      nodeId,
      cancelled: true,
    });
    const conflictReceipt = rejected(
      'cancel',
      COLLAB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      'cancel idempotency key was reused with a different request or target',
      validated.details.request.requestId,
    );
    const completedRunReceipt = rejected(
      'cancel',
      'run_completed',
      'a completed run cannot be cancelled or rewritten',
      validated.details.request.requestId,
    );
    if (run.status === 'completed') {
      const prior = recovered.receipts.get(idempotencyKey);
      if (!prior) return completedRunReceipt;
      return prior.requestDigest === cancelDigest ? clone(prior.receipt) : conflictReceipt;
    }
    const cancelIntentTarget = (turnIds) => ({
      runId,
      nodeId: nodeId || null,
      turnIds: [...turnIds].sort(),
    });
    const cancelIntentsFor = (scheduler) => {
      if (
        !scheduler.cancelIntents
        || typeof scheduler.cancelIntents !== 'object'
        || Array.isArray(scheduler.cancelIntents)
      ) {
        scheduler.cancelIntents = {};
      }
      return scheduler.cancelIntents;
    };
    const intentTargetTurns = (state, intent) => {
      if (
        intent?.target?.runId !== runId
        || intent.target.nodeId !== (nodeId || null)
        || !Array.isArray(intent.target.turnIds)
      ) {
        return null;
      }
      const turns = intent.target.turnIds.map(
        (turnId) => state.run.turns.find((turn) => turn.turnId === turnId),
      );
      if (turns.some((turn) => !turn || (nodeId && turn.nodeId !== nodeId))) return null;
      return turns;
    };
    const pollutedCancellation = (state) => (
      state.cancelled === true
      && state.cancelling === true
    );
    let requested;
    try {
      requested = await this.store.transact(runId, commitOptions, (state) => {
        const scheduler = ensureSchedulerState(state.run);
        const existingCancelIntents = (
          scheduler.cancelIntents
          && typeof scheduler.cancelIntents === 'object'
          && !Array.isArray(scheduler.cancelIntents)
        ) ? scheduler.cancelIntents : {};
        // Older snapshots retained staged entries after committing a receipt.
        // Only a matching durable receipt makes one safe to forget.
        for (const [key, intent] of Object.entries(existingCancelIntents)) {
          const prior = recovered.receipts.get(key);
          if (prior && prior.requestDigest === intent?.requestDigest
            && prior.receipt?.status === COLLAB_STATUSES.COMPLETED) {
            delete existingCancelIntents[key];
          }
        }
        const existingIntent = existingCancelIntents[idempotencyKey] || null;
        if (existingIntent) {
          const existingTurns = intentTargetTurns(state, existingIntent);
          if (
            existingIntent.requestDigest !== cancelDigest
            || !existingTurns
          ) {
            return { state, result: { conflictReceipt } };
          }
          if (cancellationCommitted(state)) return { state, receipt };
          return { state, result: { turns: clone(existingTurns) } };
        }
        if (cancellationCommitted(state)) return { state, receipt };
        if (state.run.status === 'completed') {
          return { state, result: completedRunReceipt };
        }
        const targetTurns = state.run.turns.filter((turn) => !nodeId || turn.nodeId === nodeId);
        const unfinished = targetTurns.find((turn) => (
          ['capturing', 'cancelling'].includes(turn.status)
          || (turn.status === 'effect_unknown' && cancelIntentForTurn(scheduler, runId, turn.turnId))
        ));
        if (unfinished) {
          const stagedIntent = cancelIntentForTurn(
            scheduler,
            runId,
            unfinished.turnId,
          );
          return {
            state,
            result: {
              unfinished: clone(unfinished),
              stagedRequestId: stagedIntent?.requestId || null,
            },
          };
        }
        if (!nodeId) {
          state.cancelling = true;
          state.run.status = 'cancelling';
        }
        const requestedTurns = targetTurns.filter((turn) => (
          ['active', 'waiting', 'effect_unknown', 'permission_required'].includes(turn.status)
        ));
        for (const turn of requestedTurns) {
          turn.cancelRequestedFromStatus = turn.status;
          turn.status = 'cancelling';
          turn.cancelRequestedAt = new Date(this.now()).toISOString();
          const node = nodeOf(state.run, turn.nodeId);
          if (node) node.status = 'cancelling';
          if (turn.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
        }
        const cancelIntents = cancelIntentsFor(scheduler);
        cancelIntents[idempotencyKey] = {
          requestId: validated.details.request.requestId,
          requestDigest: cancelDigest,
          target: cancelIntentTarget(
            requestedTurns.map((turn) => turn.turnId),
          ),
          requestedAt: new Date(this.now()).toISOString(),
        };
        return {
          state,
          events: [{ type: 'cancel_requested', nodeId }],
          result: { turns: clone(requestedTurns) },
        };
      });
    } catch (error) {
      if (error?.code === COLLAB_ERROR_CODES.IDEMPOTENCY_CONFLICT) {
        return conflictReceipt;
      }
      throw error;
    }
    if (requested.conflictReceipt) return requested.conflictReceipt;
    if (requested.status === COLLAB_STATUSES.REJECTED) return requested;
    if (requested.status === COLLAB_STATUSES.COMPLETED) {
      if (!nodeId && pollutedCancellation(recovered.state)) {
        await this.store.transact(runId, {}, (state) => {
          if (!pollutedCancellation(state)) return { state };
          state.cancelling = false;
          state.run.status = 'cancelled';
          return { state, events: [{ type: 'cancel_replay_repaired' }] };
        });
      }
      return requested;
    }
    if (requested.unfinished) {
      return blockedResult({
        code: 'effect_unknown',
        message: `turn ${requested.unfinished.turnId} is ${requested.unfinished.status}`,
        continueCondition: requested.stagedRequestId
          ? `reuse the original requestId ${JSON.stringify(requested.stagedRequestId)} to finish the staged cancellation`
          : 'wait for capture or reconcile the existing cancellation before retrying',
      });
    }
    const evidence = [];
    for (const turn of requested.turns) {
      const { node, participant } = recoveryContextFor(
        run,
        turn.nodeId,
        turn.nodeRevision,
      );
      if (!node || !participant) {
        return blockedResult({
          code: 'effect_unknown',
          message: `cancellation for ${turn.turnId} has no recoverable node or participant binding`,
          waitingOn: [turn.nodeId],
          continueCondition: 'restore the removed node and participant evidence before cancelling',
        });
      }
      const adapter = this.#adapter(participant);
      let observed = this.runtime.observeTurnCallRef(adapter, turn, {
        runId,
        participantId: participant.participantId,
      });
      let boundTurn = turn;
      let cancellation;
      let terminalProof = null;
      let cancelEffect = null;
      let lastProbe = null;
      if (!observed.ok) {
        cancellation = {
          status: 'unknown',
          message: observed.message,
          evidence: clone(observed),
          callRef: observed.callRef || turn.callRef || null,
        };
      } else {
        const bound = await this.store.transact(runId, commitOptions, (state) => {
          if (cancellationCommitted(state)) return { state, result: receipt };
          const scheduler = ensureSchedulerState(state.run);
          const current = state.run.turns.find((item) => item.turnId === turn.turnId);
          if (
            !current
            || current.cancelRequestedAt !== turn.cancelRequestedAt
            || current.nodeId !== turn.nodeId
          ) {
            return {
              state,
              result: {
                ok: false,
                message: 'turn changed before its callRef could be bound',
              },
            };
          }
          const binding = bindTurnCallRef(state.run, current, observed.callRef);
          if (!binding.ok) {
            return { state, result: binding };
          }
          if (current.sessionKey) {
            scheduler.executionSlots[current.sessionKey] = current.turnId;
          }
          return {
            state,
            events: binding.newlyBound
              ? [{ type: 'turn_call_ref_bound', turnId: current.turnId, callRef: binding.callRef }]
              : [],
            result: binding,
          };
        });
        if (bound.status === COLLAB_STATUSES.COMPLETED) return bound;
        if (!bound?.ok) {
          cancellation = {
            status: 'unknown',
            message: bound?.message || 'failed to bind the cancellation callRef',
            evidence: clone(bound || null),
            callRef: bound?.callRef || turn.callRef || null,
          };
        } else {
          boundTurn = {
            ...turn,
            callRef: bound.callRef,
          };
          const claimed = await this.store.transact(runId, {}, (state) => {
            if (cancellationCommitted(state)) {
              return { state, result: { committedReceipt: receipt } };
            }
            const scheduler = ensureSchedulerState(state.run);
            const intent = scheduler.cancelIntents?.[idempotencyKey];
            const current = state.run.turns.find(
              (item) => item.turnId === turn.turnId,
            );
            if (
              intent?.requestDigest !== cancelDigest
              || !intentTargetTurns(state, intent)
              || !current
              || current.callRef !== bound.callRef
            ) {
              return {
                state,
                result: {
                  ok: false,
                  message: 'cancel intent changed before its external effect could be claimed',
                  callRef: current?.callRef || bound.callRef || null,
                },
              };
            }
            const effects = (
              intent.cancelEffects
              && typeof intent.cancelEffects === 'object'
              && !Array.isArray(intent.cancelEffects)
            ) ? intent.cancelEffects : {};
            intent.cancelEffects = effects;
            const existing = effects[turn.turnId];
            if (existing) {
              if (!validCancelEffect(existing, {
                turnId: turn.turnId,
                callRef: bound.callRef,
              })) {
                return {
                  state,
                  result: {
                    ok: false,
                    message: 'persisted cancellation effect identity is corrupt',
                    callRef: bound.callRef,
                    effect: clone(existing),
                  },
                };
              }
              if (
                current.manualTerminationEvidence
                && !validTerminationProof(current.manualTerminationEvidence, {
                  runId,
                  turnId: turn.turnId,
                  ...terminationProofContextFor(state, current),
                })
              ) {
                return {
                  state,
                  result: {
                    ok: false,
                    message: 'persisted manual termination evidence no longer matches the turn',
                    callRef: bound.callRef,
                    effect: clone(existing),
                  },
                };
              }
              return {
                state,
                result: {
                  ok: true,
                  claimed: false,
                  effect: clone(existing),
                  manualTerminationEvidence: clone(
                    current.manualTerminationEvidence || null,
                  ),
                },
              };
            }
            const acquiredAtMs = this.now();
            const effect = {
              version: 1,
              owner: this.runnerId,
              generation: randomUUID(),
              turnId: turn.turnId,
              callRef: bound.callRef,
              status: 'in_flight',
              acquiredAt: new Date(acquiredAtMs).toISOString(),
              leaseExpiresAt: new Date(
                acquiredAtMs + CANCEL_EFFECT_LEASE_MS,
              ).toISOString(),
            };
            effects[turn.turnId] = effect;
            return {
              state,
              events: [{
                type: 'cancel_effect_claimed',
                turnId: turn.turnId,
                callRef: bound.callRef,
                generation: effect.generation,
              }],
              result: {
                ok: true,
                claimed: true,
                effect: clone(effect),
              },
            };
          });
          if (claimed?.committedReceipt) return claimed.committedReceipt;
          if (!claimed?.ok) {
            cancellation = {
              status: 'unknown',
              message: claimed?.message || 'failed to claim the cancellation effect',
              evidence: clone(claimed || null),
              callRef: claimed?.callRef || boundTurn.callRef || null,
            };
          } else {
            cancelEffect = claimed.effect;
            if (claimed.claimed) {
              try {
                cancellation = await this.runtime.cancelTurn(adapter, boundTurn, {
                  runId,
                  participantId: participant.participantId,
                });
              } catch (error) {
                cancellation = {
                  status: 'unknown',
                  message: error?.message || String(error),
                  evidence: error?.evidence || null,
                  callRef: error?.callRef || boundTurn.callRef || null,
                };
              }
            } else if (claimed.manualTerminationEvidence) {
              terminalProof = clone(claimed.manualTerminationEvidence);
              cancellation = {
                status: terminalProof.status,
                callRef: terminalProof.callRef,
                evidence: clone(terminalProof),
                ...(terminalProof.status === 'terminated'
                  ? { termination: clone(terminalProof.termination) }
                  : { isolationEvidence: clone(terminalProof.isolation) }),
              };
            } else {
              cancellation = {
                status: 'unknown',
                message: `cancellation effect ${cancelEffect.generation} may have entered ${cancelEffect.owner}; probe only`,
                evidence: clone(cancelEffect),
                callRef: cancelEffect.callRef,
              };
            }
          }
        }
      }
      if (
        !['terminated', 'isolated'].includes(cancellation?.status)
        && cancellation?.probe === undefined
      ) {
        try {
          const probe = await this.runtime.probeTurn(adapter, boundTurn, {
            runId,
            participantId: participant.participantId,
          });
          lastProbe = clone(probe);
          if (['terminated', 'isolated'].includes(probe?.status)) {
            cancellation = {
              ...probe,
              callRef: probe.callRef || cancellation.callRef || boundTurn.callRef || null,
              cancellation,
            };
          }
        } catch (error) {
          cancellation = {
            ...cancellation,
            probeError: error?.message || String(error),
          };
        }
      }
      if (
        ['terminated', 'isolated'].includes(cancellation?.status)
        && !terminalProof
      ) {
        terminalProof = buildTerminationProof(cancellation, {
          runId,
          turnId: turn.turnId,
          turn: boundTurn,
          dispatchIntent: dispatchIntentForTurn(run, boundTurn),
          cancelEffect,
          adapterId: adapter?.adapterId || participant.adapterId || null,
          trustedTurnBinding: true,
        });
        if (!terminalProof) {
          cancellation = {
            status: 'unknown',
            message: 'cancellation did not provide a complete terminal proof',
            evidence: clone(cancellation || null),
            callRef: cancellation?.callRef || boundTurn.callRef || null,
          };
        }
      }
      evidence.push({
        turnId: turn.turnId,
        cancellation,
        proof: terminalProof,
        effect: cancelEffect ? clone(cancelEffect) : null,
      });
      if (!['terminated', 'isolated'].includes(cancellation?.status)) {
        const blocked = await this.store.transact(runId, commitOptions, (state) => {
          if (cancellationCommitted(state)) return { state, result: receipt };
          const scheduler = ensureSchedulerState(state.run);
          const currentTurn = state.run.turns.find((item) => item.turnId === turn.turnId);
          const currentNode = currentTurn ? nodeOf(state.run, currentTurn.nodeId) : null;
          const currentEffect = scheduler.cancelIntents?.[idempotencyKey]
            ?.cancelEffects?.[turn.turnId];
          if (
            cancelEffect
            && !sameCancelEffectAttempt(currentEffect, cancelEffect, {
              turnId: turn.turnId,
              callRef: cancelEffect.callRef,
            })
          ) {
            return {
              state,
              result: {
                ok: false,
                code: 'cancel_effect_identity_conflict',
                message: 'cancellation effect ownership changed while its outcome was unknown',
                effect: clone(currentEffect || null),
              },
            };
          }
          if (currentEffect && currentEffect.status !== 'completed') {
            currentEffect.status = 'unknown';
            currentEffect.updatedAt = new Date(this.now()).toISOString();
            currentEffect.lastOutcome = {
              code: cancellation?.code || 'cancel_termination_unknown',
              message: cancellation?.message
                || `cancellation of ${turn.turnId} did not provide termination evidence`,
            };
          }
          if (currentTurn) {
            const callRefBinding = bindTurnCallRef(
              state.run,
              currentTurn,
              cancellation?.callRef,
            );
            const persistedCallRef = callRefBinding.callRef || currentTurn.callRef || null;
            currentTurn.status = 'effect_unknown';
            currentTurn.callRef = persistedCallRef;
            const cancellationReason = cancellation?.message
              || `cancellation of ${turn.turnId} did not provide termination evidence`;
            currentTurn.unknownReason = callRefBinding.ok
              ? cancellationReason
              : `${cancellationReason}: ${callRefBinding.message}`;
            currentTurn.terminationEvidence = clone(cancellation);
          if (lastProbe) currentTurn.lastCancelProbe = clone(lastProbe);
            if (currentTurn.sessionKey) {
              scheduler.executionSlots[currentTurn.sessionKey] = currentTurn.turnId;
            }
          }
          if (currentNode) currentNode.status = 'effect_unknown';
          const blockedValue = setBlocked(
            state.run,
            'effect_unknown',
            `cancellation of ${turn.turnId} did not provide termination evidence`,
            {
              continueCondition: nodeId
                ? 'resume after confirming the old turn terminated or isolating its effects'
                : 'retry cancel with its original requestId after confirming termination or isolation',
              now: this.now(),
            },
          );
          if (currentEffect && currentEffect.status !== 'completed') {
            blockedValue.manualResolutionRequired = true;
            blockedValue.cancelEffect = clone({
              turnId: currentTurn?.turnId || turn.turnId,
              callRef: currentEffect.callRef,
              generation: currentEffect.generation,
              status: currentEffect.status,
            });
            blockedValue.resolutionMethods = ['not_entered', 'terminated', 'isolated'];
          }
          scheduler.blocked = clone(blockedValue);
          return {
            state,
            events: currentEffect
              ? [{
                  type: 'cancel_effect_unknown',
                  turnId: turn.turnId,
                  generation: currentEffect.generation,
                }]
              : [{ type: 'cancel_termination_unknown', turnId: turn.turnId }],
            result: currentEffect
              ? {
                  ...blockedValue,
                  effect: clone(currentEffect),
                  termination: clone(cancellation),
                  probe: clone(lastProbe),
                }
              : {
                  ...blockedValue,
                  termination: clone(cancellation),
                  probe: clone(lastProbe),
                },
          };
        });
        if (blocked?.ok === false) return blockedResult(blocked);
        return blocked.status === COLLAB_STATUSES.COMPLETED ? blocked : blockedResult(blocked);
      }
    }
    const committed = await this.store.transact(
      runId,
      commitOptions,
      (state) => {
        const scheduler = ensureSchedulerState(state.run);
        const cancelIntents = cancelIntentsFor(scheduler);
        const intent = cancelIntents[idempotencyKey];
        if (
          intent?.requestDigest !== cancelDigest
          || !intentTargetTurns(state, intent)
        ) {
          return { state, result: { conflictReceipt } };
        }
        for (const item of evidence) {
          if (!item.proof) continue;
          const currentTurn = state.run.turns.find((turn) => (
            turn.turnId === item.turnId
          ));
          const currentEffect = intent.cancelEffects?.[item.turnId];
          if (
            !currentTurn
            ||
            !item.effect
            || !sameCancelEffectAttempt(currentEffect, item.effect, {
              turnId: item.turnId,
              callRef: item.proof.callRef,
            })
            || !validTerminationProof(item.proof, {
              runId,
              turnId: item.turnId,
              ...terminationProofContextFor(state, currentTurn),
            })
          ) {
            return {
              state,
              result: {
                ok: false,
                code: 'cancel_effect_identity_conflict',
                message: `cancellation effect for ${item.turnId} changed before commit`,
                effect: clone(currentEffect || null),
              },
            };
          }
          currentEffect.status = 'completed';
          currentEffect.completedAt = new Date(this.now()).toISOString();
          currentEffect.terminalDigest = item.proof.digest;
          currentTurn.terminationEvidence = clone(item.proof);
          currentTurn.cancelEffect = {
            version: 1,
            owner: currentEffect.owner,
            generation: currentEffect.generation,
            turnId: currentTurn.turnId,
            callRef: currentEffect.callRef,
            status: 'completed',
            completedAt: currentEffect.completedAt,
            terminalDigest: item.proof.digest,
          };
        }
        if (!nodeId) state.cancelling = false;
        if (nodeId) {
          const node = nodeOf(state.run, nodeId);
          if (node) {
            node.status = 'cancelled';
            node.wait = null;
          }
          const removedRecord = removedNodeRecordFor(state.run, nodeId);
          for (const turn of state.run.turns) {
            if (
              turn.nodeId === nodeId
              && ['active', 'waiting', 'effect_unknown', 'permission_required', 'cancelling']
                .includes(turn.status)
            ) {
              turn.status = 'cancelled';
              turn.permissionStatus = 'cancelled';
              turn.permissionRequests = [];
              turn.terminationEvidence = clone(
                evidence.find((item) => item.turnId === turn.turnId)?.proof || null,
              );
              if (removedRecord) {
                removedRecord.resolution = {
                  status: turn.terminationEvidence?.status || 'cancelled',
                  turnId: turn.turnId,
                  evidence: clone(turn.terminationEvidence),
                  resolvedAt: new Date(this.now()).toISOString(),
                };
              }
              if (turn.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
            }
          }
        } else {
          state.cancelled = true;
          state.run.status = 'cancelled';
          scheduler.executionSlots = {};
          for (const turn of state.run.turns) {
            if (
              ['active', 'waiting', 'effect_unknown', 'permission_required', 'cancelling']
                .includes(turn.status)
            ) {
              turn.status = 'cancelled';
              turn.permissionStatus = 'cancelled';
              turn.permissionRequests = [];
              const node = nodeOf(state.run, turn.nodeId);
              if (node) {
                node.status = 'cancelled';
                node.wait = null;
              }
              turn.terminationEvidence = clone(
                evidence.find((item) => item.turnId === turn.turnId)?.proof || null,
              );
              const removedRecord = removedNodeRecordFor(
                state.run,
                turn.nodeId,
                turn.nodeRevision,
              );
              if (removedRecord) {
                removedRecord.resolution = {
                  status: turn.terminationEvidence?.status || 'cancelled',
                  turnId: turn.turnId,
                  evidence: clone(turn.terminationEvidence),
                  resolvedAt: new Date(this.now()).toISOString(),
                };
              }
            }
          }
        }
        const cancelledTurnIds = new Set(
          state.run.turns
            .filter((turn) => turn.status === 'cancelled')
            .map((turn) => turn.turnId),
        );
        const cancelledAt = new Date(this.now()).toISOString();
        for (const approval of Object.values(state.run.pendingApprovals || {})) {
          if (approval.status === 'pending' && cancelledTurnIds.has(approval.turnId)) {
            approval.status = 'cancelled';
            approval.authorizationStatus = 'cancelled';
            approval.usedAt = cancelledAt;
          }
        }
        scheduler.blocked = null;
        state.run.blocked = null;
        // The store commits this snapshot and its replay receipt atomically.
        delete cancelIntents[idempotencyKey];
        return {
          state,
          events: [{ type: 'cancel_committed', nodeId }],
          receipt,
        };
      },
    );
    if (committed?.ok === false) {
      return blockedResult({
        code: committed.code || 'cancel_effect_identity_conflict',
        message: committed.message || 'cancellation effect identity changed before commit',
        waitingOn: [],
        continueCondition: 'inspect the persisted cancellation effect record and resolve the conflicting writer before retrying',
        effect: clone(committed.effect || null),
      });
    }
    return committed.conflictReceipt || committed;
  }

  async #validatePlanAdapters(plan) {
    const participants = new Map(
      (plan.participants || []).map(
        (participant) => [participant.participantId, participant],
      ),
    );
    for (const node of plan.nodes || []) {
      const participant = participants.get(node.participantId);
      const selection = await this.#selectAdapter(participant, { node });
      if (!selection.ok) return selection;
    }
    return null;
  }

  async #selectAdapter(participant, { node = null } = {}) {
    const failed = (message) => ({
      ok: false,
      code: COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
      message,
    });
    if (
      typeof participant?.participantId !== 'string'
      || participant.participantId === ''
      || typeof participant?.adapterId !== 'string'
      || participant.adapterId === ''
    ) {
      return failed('participant requires participantId and adapterId before dispatch');
    }
    const entries = Object.entries(this.adapters || {})
      .filter(([, adapter]) => adapter && typeof adapter === 'object');
    const participantSpecific = entries.find(
      ([key]) => key === (participant.adapterBinding || participant.participantId),
    );
    let selected = participantSpecific || null;
    if (!selected) {
      const matching = entries.filter(([key, adapter]) => (
        key === participant.adapterId
        || adapter.adapterId === participant.adapterId
      ));
      if (matching.length > 1) {
        return failed(
          `adapterId ${participant.adapterId} is ambiguous for participant ${participant.participantId}`,
        );
      }
      selected = matching[0] || null;
    }
    if (!selected) {
      return failed(
        `no adapter is bound for participant ${participant.participantId} (${participant.adapterId})`,
      );
    }
    const adapter = selected[1];
    if (adapter.adapterId !== participant.adapterId) {
      return failed(
        `participant ${participant.participantId} is bound to adapter ${adapter.adapterId || '(missing)'} instead of ${participant.adapterId}`,
      );
    }
    const getCapability = adapterOwnOperation(adapter, 'getCapability');
    if (!getCapability) {
      return failed(
        `adapter ${participant.adapterId} has no verified capability profile`,
      );
    }
    let rawCapability;
    try {
      rawCapability = await getCapability.call(adapter);
    } catch (error) {
      return failed(
        `adapter ${participant.adapterId} capability is unavailable: ${error?.message || String(error)}`,
      );
    }
    const normalized = normalizeAdapterCapability(rawCapability);
    if (!normalized.ok) {
      return failed(
        `adapter ${participant.adapterId} capability is incomplete or invalid`,
      );
    }
    const capability = normalized.capability;
    if (capability.verified !== true) {
      return failed(`adapter ${participant.adapterId} capability is not verified`);
    }
    if (capability.adapterId !== participant.adapterId) {
      return failed(
        `capability profile ${capability.adapterId} does not belong to adapter ${participant.adapterId}`,
      );
    }
    const missingOperation = capability.operations.find(
      (operation) => !adapterOwnOperation(adapter, operation),
    );
    if (missingOperation) {
      return failed(
        `adapter ${participant.adapterId} does not implement verified operation ${missingOperation}`,
      );
    }
    const model = node?.model || participant.model || null;
    if (model && !(capability.models || []).includes(model)) {
      return failed(
        `adapter ${participant.adapterId} capability does not verify model ${model}`,
      );
    }
    const effort = node?.effort || participant.effort || null;
    if (effort && !(capability.efforts || []).includes(effort)) {
      return failed(
        `adapter ${participant.adapterId} capability does not verify effort ${effort}`,
      );
    }
    return {
      ok: true,
      adapter,
      capability,
      source: participantSpecific ? 'participant' : 'adapter',
    };
  }

  #adapter(participant) {
    return this.adapters[participant?.adapterBinding || participant?.participantId]
      || this.adapters[participant?.adapterId]
      || null;
  }

  async #reconcileOrphanedTurns(runId) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    const scheduler = ensureSchedulerState(run);
    const orphans = run.turns.filter((turn) => {
      if (!['active', 'capturing', 'cancelling'].includes(turn.status)) return false;
      const intent = scheduler.dispatchIntents.find((item) => item.turnId === turn.turnId);
      return (
        this.effectUnknownPending.has(turn.turnId)
        ||
        (turn.runnerId && turn.runnerId !== this.runnerId)
        || (!turn.runnerId && !!intent && intent.runnerId !== this.runnerId)
      );
    });
    if (!orphans.length) return false;
    await this.store.transact(runId, {}, (state) => {
      if (cancellationCommitted(state) || cancellationRequested(state)) return { state };
      const currentScheduler = ensureSchedulerState(state.run);
      const reconciledTurnIds = [];
      for (const orphan of orphans) {
        const turn = state.run.turns.find((item) => item.turnId === orphan.turnId);
        if (!turn || !['active', 'capturing', 'cancelling'].includes(turn.status)) continue;
        const intent = currentScheduler.dispatchIntents.find(
          (item) => item.turnId === turn.turnId,
        );
        if (cancelIntentForTurn(currentScheduler, runId, turn.turnId)) continue;
        turn.status = 'effect_unknown';
        turn.callRef = turn.callRef || intent?.callRef || null;
        turn.unknownReason = orphan.status === 'active'
          ? 'scheduler process changed after the dispatch intent was committed'
          : `scheduler process changed while the turn was ${orphan.status}`;
        const node = nodeOf(state.run, turn.nodeId);
        if (node) {
          node.status = 'effect_unknown';
          node.wait = null;
        }
        if (turn.sessionKey) {
          currentScheduler.executionSlots[turn.sessionKey] = turn.turnId;
        }
        reconciledTurnIds.push(turn.turnId);
      }
      if (reconciledTurnIds.length === 0) return { state };
      const blocked = setBlocked(
        state.run,
        'effect_unknown',
        'an orphaned active turn requires termination or isolation evidence before redispatch',
        {
          continueCondition: 'resume after probing the previous adapter turn and confirming termination or isolation',
          now: this.now(),
        },
      );
      currentScheduler.blocked = clone(blocked);
      return {
        state,
        events: [{
          type: 'orphaned_turns_paused',
          turnIds: reconciledTurnIds,
        }],
      };
    });
    return true;
  }

  async #prepareDispatch(runId, nodeId) {
    return this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const node = nodeOf(run, nodeId);
      if (
        !node
        || (run.managedInitiator?.node !== node && !isNodeReady(run, node))
        || cancellationCommitted(state)
        || cancellationRequested(state)
        || ['completed', 'preparing'].includes(run.status)
        || scheduler.blocked?.code === 'close_in_progress'
      ) {
        return { state, events: [], result: null };
      }
      const participant = participantOf(run, node.participantId);
      const managed = run.managedInitiator?.node === node;
      const delivery = managed ? managedInitiatorInput(run) : null;
      if (managed && (!delivery?.pending || !['pending', 'waiting'].includes(node.status))) {
        return { state, events: [], result: null };
      }
      const messages = delivery?.messages || messageForParticipant(run, participant.participantId);
      if (!managed && node.status === 'waiting' && messages.length === 0) {
        return {
          state,
          events: [],
          result: null,
        };
      }
      const sessionKey = sessionKeyOf(participant);
      if (scheduler.executionSlots[sessionKey]) {
        return {
          state,
          events: [],
          result: null,
        };
      }
      const sessionHandleKey = this.worktreeManager
        ? JSON.stringify([sessionKey, nodeId])
        : sessionKey;
      const previous = this.worktreeManager
        ? run.turns.findLast((turn) => turn.sessionKey === sessionKey && turn.sessionBinding)
        : null;
      const legacyHandle = scheduler.sessionHandles[sessionKey];
      const existingSession = scheduler.sessionHandles[sessionHandleKey]
        || (previous?.nodeId === nodeId && previous.sessionBinding.cwd === legacyHandle?.cwd ? legacyHandle : null);
      const attempt = (node.attempt || 0) + 1;
      const turnId = `turn-${node.nodeId}-r${node.nodeRevision}-a${attempt}`;
      const dispatchId = `dispatch-${randomUUID()}`;
      const inputSnapshot = inputSnapshotFor(run, node, messages);
      if (!managed && isReviewRole(participant.role)) {
        const candidate = run.candidates.find(item =>
          item.candidateId === run.currentCandidateId && item.status === 'frozen');
        if (candidate) {
          inputSnapshot.reviewCandidate = {
            candidateId: candidate.candidateId,
            approvalDigest: candidate.approvalDigest,
            treeSha: candidate.treeSha || null,
            evidenceDigest: candidate.evidenceDigest,
          };
        }
      }
      if (managed) {
        inputSnapshot.candidate = delivery.candidate;
        inputSnapshot.resultIds = delivery.results.map((result) => result.resultId);
      }
      const turn = {
        turnId,
        nodeId: node.nodeId,
        nodeRevision: node.nodeRevision,
        participantId: participant.participantId,
        attempt,
        dispatchId,
        sessionKey,
        sessionHandleKey,
        runnerId: this.runnerId,
        inputSnapshot,
        ...(managed ? { purpose: 'initiator' } : {}),
        status: 'active',
        startedAt: new Date(this.now()).toISOString(),
        callRef: null,
      };
      run.turns.push(turn);
      node.status = 'running';
      node.attempt = attempt;
      node.wakePending = false;
      node.lastSeenSeq = messages.at(-1)?.seq || node.lastSeenSeq || 0;
      scheduler.executionSlots[sessionKey] = turnId;
      scheduler.turnCounter += 1;
      scheduler.dispatchGeneration = (scheduler.dispatchGeneration || 0) + 1;
      scheduler.dispatchIntents.push({
        dispatchId,
        turnId,
        nodeId: node.nodeId,
        participantId: participant.participantId,
        attempt,
        runnerId: this.runnerId,
        inputSnapshot: clone(inputSnapshot),
        sessionMode: existingSession ? 'resume' : 'open',
        intendedAt: new Date(this.now()).toISOString(),
      });
      clearBlocked(run);
      run.status = 'active';
      return {
        state,
        events: [{
          type: 'dispatch_intent',
          turnId,
          nodeId: node.nodeId,
          inputSnapshot: clone(inputSnapshot),
        }],
        result: {
          turn: clone(turn),
          node: clone(node),
          participant: clone(participant),
          controlRoot: run.controlRoot,
          sessionKey: sessionHandleKey,
          existingSession: clone(existingSession),
          inputSnapshot: clone(inputSnapshot),
          authorizedInputs: managed ? { results: clone(delivery.results) }
            : authorizedInputsFor(run, node, messages),
          managed: managed ? {
            initiatorId: run.initiatorId,
            mode: run.mode,
            task: run.task,
            taskTitle: state.startScope?.taskTitle || null,
            constraints: clone(run.constraints),
            planRevision: run.planRevision,
            candidate: clone(delivery.candidate),
            pendingNodes: [...delivery.pendingNodes],
          } : null,
          messages: clone(messages),
        },
      };
    });
  }

  async #persistSessionHandle(runId, sessionKey, sessionHandle, turnId, sessionFacts) {
    await this.store.transact(runId, {}, (state) => {
      const scheduler = ensureSchedulerState(state.run);
      scheduler.sessionHandles[sessionKey] = clone(sessionHandle);
      const turn = state.run.turns.find((item) => item.turnId === turnId);
      const intent = scheduler.dispatchIntents.find((item) => item.turnId === turnId);
      if (turn) Object.assign(turn, clone(sessionFacts));
      if (intent) Object.assign(intent, clone(sessionFacts));
      return {
        state,
        events: [{
          type: 'session_handle_bound',
          sessionKey,
          turnId,
          sessionMode: sessionFacts.sessionMode,
          historyMode: sessionFacts.historyMode,
          historyOwner: sessionFacts.historyOwner,
        }],
      };
    });
  }

  async #persistWorkspace(runId, prepared, workspace, executionFence) {
    const workspaceRecord = this.runtime.workspaceRecord(workspace);
    const fenceRecord = this.runtime.executionFenceRecord(executionFence);
    await this.store.transact(runId, {}, (state) => {
      const scheduler = ensureSchedulerState(state.run);
      const turn = state.run.turns.find((item) => item.turnId === prepared.turn.turnId);
      const intent = scheduler.dispatchIntents.find(
        (item) => item.turnId === prepared.turn.turnId,
      );
      const workspaceFacts = {
        workspace: clone(workspaceRecord),
        executionFence: clone(fenceRecord),
      };
      if (turn) Object.assign(turn, clone(workspaceFacts));
      if (intent) Object.assign(intent, clone(workspaceFacts));
      scheduler.workspaceHandles[prepared.node.nodeId] = {
        runId,
        nodeId: prepared.node.nodeId,
        ...clone(workspaceFacts),
      };
      return {
        state,
        events: [{
          type: 'workspace_bound',
          nodeId: prepared.node.nodeId,
          turnId: prepared.turn.turnId,
          mode: workspaceRecord?.mode || null,
          fenceBackend: fenceRecord?.backend || null,
        }],
      };
    });
  }

  async #stageCapturedResult(runId, prepared, adapterResult, session) {
    let staged = null;
    await this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
      const node = nodeOf(run, prepared.node.nodeId);
      const identity = turn ? identityFor(run, turn.participantId) : null;
      const callRefBinding = bindTurnCallRef(run, turn, adapterResult?.callRef);
      if (
        !callRefBinding.ok
        ||
        !writesTaskTree(run, node)
        || turn?.status !== 'active'
        || turn.purpose === 'initiator'
        || turn.nodeId !== prepared.node.nodeId
        || turn.attempt !== prepared.turn.attempt
        || turn.nodeRevision !== prepared.turn.nodeRevision
        || !turnInputsCompatibleWithPlan(run, turn)
        || participantIdOf(identity) !== turn.participantId
        || node?.nodeRevision !== turn.nodeRevision
      ) {
        throw Object.assign(
          new Error('worktree proposal no longer matches the active ledger turn'),
          { code: COLLAB_ERROR_CODES.STALE_TURN },
        );
      }
      const send = Object.hasOwn(adapterResult, 'relayMessage')
        ? workerMessage(state, identity, turn, adapterResult.relayMessage)
        : null;
      if (send && send.status !== COLLAB_STATUSES.VALIDATED) {
        throw Object.assign(new Error(send.error?.message || send.code), {
          code: 'relay_message_invalid',
        });
      }
      const resultId = `result-${randomUUID()}`;
      const result = {
        resultId,
        runId,
        nodeId: turn.nodeId,
        nodeRevision: turn.nodeRevision,
        participantId: turn.participantId,
        attempt: turn.attempt,
        turnId: turn.turnId,
        inputSnapshot: clone(turn.inputSnapshot),
        body: clone(adapterResult?.body ?? null),
        ...(send ? { relayMessage: send.details.request } : {}),
        officialResult: {
          adapterStatus: adapterResult?.status || null,
          callRef: callRefBinding.callRef || null,
          adapterEvidence: clone(adapterResult?.evidence || null),
        },
        status: 'capturing',
        stagedAt: new Date(this.now()).toISOString(),
      };
      run.results.push(result);
      turn.callRef = callRefBinding.callRef || turn.callRef || null;
      turn.adapterStatus = result.officialResult.adapterStatus;
      turn.adapterEvidence = clone(result.officialResult.adapterEvidence);
      turn.status = 'capturing';
      turn.resultId = resultId;
      turn.captureStartedAt = result.stagedAt;
      if (node) {
        node.status = 'capturing';
        node.wait = null;
      }
      const facts = this.store.turnCaptureFacts(state, turn.turnId);
      staged = {
        capability: this.store.mintTurnCaptureCapability(state, turn.turnId),
        facts,
        resultId,
      };
      scheduler.noProgressSince = null;
      if (session) {
        scheduler.sessionHandles[prepared.sessionKey] = this.runtime.sessionRecord(session);
      }
      return {
        state,
        events: [{
          type: 'turn_capture_staged',
          turnId: turn.turnId,
          resultId,
        }],
      };
    });
    return staged;
  }

  async #captureWorktreeProposal(runId, prepared, adapterResult, session) {
    if (
      !this.worktreeManager
      || typeof this.worktreeManager.captureTurnOutput !== 'function'
      || typeof this.worktreeManager.verifyArtifact !== 'function'
    ) {
      const failure = {
        code: 'worktree_manager_unavailable',
        message: 'worktree proposal requires a production worktree manager with durable capture',
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
    let staged;
    try {
      staged = await this.#stageCapturedResult(runId, prepared, adapterResult, session);
    } catch (error) {
      const failure = {
        code: error?.code || 'capture_stage_failed',
        message: error?.message || String(error),
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
    const captured = await this.worktreeManager.captureTurnOutput({
      capability: staged.capability,
    });
    if (!captured?.ok) {
      const failure = captured || {
        code: 'capture_failed',
        message: 'worktree capture returned no receipt',
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
    const verified = await this.worktreeManager.verifyArtifact({
      runId,
      artifactId: captured.artifactId,
    });
    if (!verified?.ok) {
      const failure = verified || {
        code: 'artifact_verification_failed',
        message: 'artifact verification returned no receipt',
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure };
    }
    try {
      const receipt = await this.#acceptCapturedResult(runId, prepared, {
        ...captured,
        facts: staged.facts,
        verified,
      });
      return { ok: true, receipt, staged, captured, verified };
    } catch (error) {
      const failure = {
        code: error?.code || 'capture_acceptance_failed',
        message: error?.message || String(error),
      };
      await this.#markCaptureFailure(runId, prepared, failure);
      return { ok: false, failure, staged, captured, verified };
    }
  }

  async #acceptCapturedResult(runId, prepared, captureReceipt) {
    const capturedArtifact = captureReceipt?.artifact;
    const verified = captureReceipt?.verified;
    if (
      !capturedArtifact?.artifactId
      || capturedArtifact.artifactId !== captureReceipt.artifactId
    ) {
      throw Object.assign(
        new Error('capture receipt does not identify the registered artifact'),
        { code: 'capture_artifact_mismatch' },
      );
    }
    if (
      !verified?.ok
      || !verified.artifact?.artifactId
      || verified.artifact.artifactId !== capturedArtifact.artifactId
    ) {
      throw Object.assign(
        new Error('artifact verification does not match the captured artifact'),
        { code: 'capture_artifact_mismatch' },
      );
    }
    if (
      !/^sha256:[0-9a-f]{64}$/.test(String(verified.actual || ''))
      || verified.artifact.sha256 !== verified.actual
      || capturedArtifact.sha256 !== verified.actual
    ) {
      throw Object.assign(
        new Error('artifact verification does not match the captured digest'),
        { code: 'artifact_hash_mismatch' },
      );
    }
    const artifact = verified.artifact;
    if (!artifact?.artifactId || !artifact.ref) {
      throw Object.assign(
        new Error('durable capture did not return a registered artifact'),
        { code: 'capture_artifact_missing' },
      );
    }
    const idempotencyKey = `adapter-report-${prepared.turn.turnId}`;
    return this.store.transact(runId, {
      idempotencyKey,
      requestDigest: requestDigest({
        root: prepared.controlRoot,
        action: 'report',
        runId,
        nodeId: prepared.node.nodeId,
        attempt: prepared.turn.attempt,
        turnId: prepared.turn.turnId,
        outcome: 'propose',
        requestId: idempotencyKey,
        artifactId: artifact.artifactId,
      }),
    }, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
      const node = nodeOf(run, prepared.node.nodeId);
      const result = run.results.find((item) => item.resultId === turn?.resultId);
      const facts = this.store.assertTurnCaptureCurrent(state, captureReceipt.facts);
      if (
        turn?.status !== 'capturing'
        || result?.status !== 'capturing'
        || artifact.runId !== run.runId
        || artifact.nodeId !== turn.nodeId
        || artifact.turnId !== turn.turnId
        || artifact.ref.kind !== 'git_tree'
        || artifact.ref.source !== 'output'
        || artifact.ref.resultId !== result.resultId
        || artifact.ref.resultDigest !== facts.resultDigest
        || artifact.ref.baseSha !== facts.baseSha
        || artifact.ref.executionRoot !== facts.executionRoot
        || artifact.ref.executionBranch !== facts.executionBranch
      ) {
        throw Object.assign(
          new Error('durable capture artifact no longer matches the current ledger turn'),
          { code: COLLAB_ERROR_CODES.STALE_TURN },
        );
      }
      const executedMessageIds = new Set(turn.inputSnapshot?.messageIds || []);
      for (const message of run.messages || []) {
        if (executedMessageIds.has(message.messageId) && !message.processedByTurn) {
          message.processedByTurn = turn.turnId;
          message.processedAt = new Date(this.now()).toISOString();
        }
      }
      releaseTurnSlot(run, turn);
      turn.status = 'completed';
      turn.finishedAt = new Date(this.now()).toISOString();
      turn.artifactId = artifact.artifactId;
      node.status = 'completed';
      node.wait = null;
      node.wakePending = false;
      scheduler.noProgressSince = null;
      result.status = 'accepted';
      result.acceptedAt = new Date(this.now()).toISOString();
      result.artifactId = artifact.artifactId;
      result.artifactDigest = artifact.sha256;
      result.artifactIds = [artifact.artifactId];
      const events = [];
      if (result.relayMessage) {
        const message = enqueueMessage(state, result.relayMessage, turn.participantId, this.now(), turn.turnId);
        turn.outgoingMessageId = message.messageId;
        events.push({
          type: 'message_enqueued', messageId: message.messageId,
          recipient: message.recipient, seq: message.seq,
        });
      }
      const delivery = appendInbox(state, {
        kind: 'turn_result',
        sender: turn.participantId,
        recipient: run.initiatorId,
        resultId: result.resultId,
        body: '',
      });
      result.resultMessageId = delivery.messageId;
      return {
        state,
        events: [...events, {
          type: 'turn_outcome_accepted',
          turnId: turn.turnId,
          outcome: 'propose',
          artifactId: artifact.artifactId,
        }],
        receipt: completed('report', idempotencyKey, {
          accepted: true,
          outcome: 'propose',
          resultId: result.resultId,
          turnId: turn.turnId,
          artifactId: artifact.artifactId,
        }),
      };
    });
  }

  async #markCaptureFailure(runId, prepared, captureFailure) {
    let blocked = null;
    await this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
      const node = nodeOf(run, prepared.node.nodeId);
      const result = run.results.find((item) => item.turnId === prepared.turn.turnId);
      if (turn) {
        releaseTurnSlot(run, turn);
        turn.status = 'failed';
        turn.failure = {
          code: captureFailure?.code || 'capture_failed',
          message: captureFailure?.message || 'durable capture failed',
        };
      }
      if (node) node.status = 'blocked';
      if (result) {
        result.status = 'failed';
        result.failure = clone(turn?.failure || null);
      }
      blocked = setBlocked(
        run,
        'capture_failed',
        captureFailure?.message || 'durable capture failed',
        {
          failureCode: captureFailure?.code || 'capture_failed',
          continueCondition: 'repair the registered workspace or capture boundary, then resume the node',
          now: this.now(),
        },
      );
      scheduler.blocked = clone(blocked);
      return {
        state,
        events: [{
          type: 'turn_capture_failed',
          turnId: turn?.turnId || prepared.turn.turnId,
          code: captureFailure?.code || 'capture_failed',
        }],
      };
    });
    return blockedResult(blocked);
  }

  async #markEffectUnknown(runId, prepared, error, returned = null) {
    const callRef = error?.callRef || returned?.callRef || null;
    const message = error?.message || 'adapter returned an unknown side-effect state';
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.store.transact(runId, {}, (state) => {
          const run = state.run;
          const scheduler = ensureSchedulerState(run);
          const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
          const node = nodeOf(run, prepared.node.nodeId);
          if (cancellationCommitted(state, turn, node)) {
            return {
              state,
              events: [{
                type: 'late_effect_unknown_ignored_after_cancellation',
                turnId: prepared.turn.turnId,
                callRef: callRef || turn?.callRef || null,
                reason: message,
              }],
            };
          }
          const committedResult = turn ? terminalResultForTurn(run, turn) : null;
          const committedReceipt = error?.committedReceipt;
          const receiptCommitted = (
            typeof error?.reportIdempotencyKey === 'string'
            && committedReceipt?.action === 'report'
            && committedReceipt?.status === COLLAB_STATUSES.COMPLETED
            && committedReceipt?.details?.accepted === true
            && committedReceipt?.details?.turnId === prepared.turn.turnId
          );
          const repaired = reconcileCommittedTurnResults(run, {
            turnId: prepared.turn.turnId,
            nodeId: prepared.node.nodeId,
          });
          if (
            committedResult
            || receiptCommitted
            || turn?.status === 'completed'
          ) {
            return {
              state,
              events: repaired.length
                ? [{
                    type: 'effect_unknown_reconciled_from_committed_result',
                    turnIds: repaired,
                  }]
                : [],
            };
          }
          const callRefBinding = bindTurnCallRef(run, turn, callRef);
          const persistedCallRef = callRefBinding.callRef || turn?.callRef || null;
          if (turn) {
            turn.status = 'effect_unknown';
            turn.callRef = persistedCallRef;
            turn.unknownReason = callRefBinding.ok
              ? message
              : `${message}: ${callRefBinding.message}`;
            turn.terminationEvidence = clone(returned || error?.evidence || null);
            if (turn.sessionKey) {
              scheduler.executionSlots[turn.sessionKey] = turn.turnId;
            }
          }
          const intent = scheduler.dispatchIntents.find(
            (item) => item.turnId === prepared.turn.turnId,
          );
          if (intent && persistedCallRef && !intent.callRef) {
            intent.callRef = persistedCallRef;
          }
          if (node) {
            node.status = 'effect_unknown';
            node.wait = null;
          }
          const blocked = setBlocked(
            run,
            'effect_unknown',
            `side effect for ${prepared.node.nodeId} is unknown: ${message}`,
            {
              continueCondition: 'resume after confirming the old turn terminated or isolating its side effects',
              now: this.now(),
            },
          );
          scheduler.blocked = clone(blocked);
          return {
            state,
            events: [{
              type: 'effect_unknown_paused',
              turnId: prepared.turn.turnId,
              callRef: persistedCallRef,
            }],
          };
        });
        this.effectUnknownPending.delete(prepared.turn.turnId);
        return;
      } catch (markError) {
        lastError = markError;
        if (attempt < 3) await sleep(10 * attempt);
      }
    }
    this.effectUnknownPending.add(prepared.turn.turnId);
    throw Object.assign(new Error(
      `failed to persist effect_unknown for ${prepared.turn.turnId}: ${lastError?.message || String(lastError)}`,
    ), {
      code: 'effect_unknown_persist_failed',
      cause: lastError,
      callRef,
    });
  }

  async #recordManagedAdapterFailure(runId, prepared, failure) {
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this.store.transact(runId, {}, (state) => {
          const run = state.run;
          const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
          const node = nodeOf(run, prepared.node.nodeId);
          const identity = managedInitiatorFailureIdentity(run, turn);
          if (
            !prepared.managed
            || !identity
            || identity.nodeId !== prepared.node.nodeId
            || identity.participantId !== prepared.participant.participantId
            || identity.adapterId !== prepared.participant.adapterId
          ) {
            throw Object.assign(
              new Error('managed adapter failure does not match the trusted local initiator binding'),
              { code: 'managed_failure_identity_mismatch' },
            );
          }
          const callRefBinding = bindTurnCallRef(run, turn, failure?.callRef);
          if (!callRefBinding.ok) {
            throw Object.assign(
              new Error(callRefBinding.message),
              { code: COLLAB_ERROR_CODES.STALE_TURN },
            );
          }
          const recordedBy = {
            ...identity,
            callRef: callRefBinding.callRef || null,
          };
          if (turn.status === 'failed') {
            if (
              turn.failure?.code === (failure?.code || 'adapter_error')
              && turn.failure?.message === (failure?.message || 'adapter failed before producing a result')
              && turn.failureRecordedBy?.kind === recordedBy.kind
              && turn.failureRecordedBy?.turnId === recordedBy.turnId
            ) {
              return { state, events: [], result: { replayed: true } };
            }
            throw Object.assign(
              new Error('managed turn already reached a different terminal outcome'),
              { code: COLLAB_ERROR_CODES.STALE_TURN },
            );
          }
          if (
            turn.status !== 'active'
            || state.cancelling === true
            || run.status === COLLAB_STATUSES.CANCELLED
            || turn.nodeRevision !== node?.nodeRevision
            || !turnInputsCompatibleWithPlan(run, turn)
          ) {
            throw Object.assign(
              new Error('managed turn is no longer active'),
              { code: COLLAB_ERROR_CODES.STALE_TURN },
            );
          }
          // A failed delivery never acknowledges the offered inbox messages.
          releaseTurnSlot(run, turn);
          turn.status = 'failed';
          turn.finishedAt = new Date(this.now()).toISOString();
          turn.callRef = callRefBinding.callRef || null;
          turn.failure = clone(failure);
          turn.failureRecordedBy = clone(recordedBy);
          turn.adapterStatus = failure?.status || null;
          turn.adapterEvidence = clone(failure?.evidence || null);
          node.status = 'failed';
          node.wait = null;
          node.failure = clone(failure);
          node.failureRecordedBy = clone(recordedBy);
          setBlocked(
            run,
            'node_failed',
            `node ${node.nodeId} failed: ${failure?.message || failure?.code || 'adapter failure'}`,
            {
              continueCondition: 'revise the plan, resume the node, or cancel the run',
              failureCode: failure?.code || 'adapter_error',
              now: this.now(),
            },
          );
          return {
            state,
            events: [{
              type: 'managed_adapter_failure_recorded',
              turnId: turn.turnId,
              failureCode: failure?.code || 'adapter_error',
              recordedBy: {
                kind: recordedBy.kind,
                id: recordedBy.id,
                source: recordedBy.source,
              },
            }, {
              type: 'turn_outcome_accepted',
              turnId: turn.turnId,
              outcome: 'fail',
            }],
            result: { recorded: true },
          };
        });
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 2) await sleep(10 * attempt);
      }
    }
    throw lastError;
  }

  async #persistAdapterFailure(runId, prepared, adapterResult, error = null) {
    if (
      adapterResult?.sideEffect === 'unknown'
      || adapterResult?.status === 'effect_unknown'
      || adapterResult?.kind === 'effect_unknown'
      || error?.sideEffect === 'unknown'
    ) {
      await this.#markEffectUnknown(runId, prepared, error, adapterResult);
      return null;
    }
    const failure = adapterResult || {};
    if (prepared.managed) {
      try {
        await this.#recordManagedAdapterFailure(runId, prepared, failure);
        return null;
      } catch (persistenceError) {
        await this.#markEffectUnknown(runId, prepared, persistenceError, failure);
        return null;
      }
    }
    try {
      const receipt = await this.report({
        root: prepared.controlRoot,
        action: 'report',
        runId,
        nodeId: prepared.node.nodeId,
        attempt: prepared.turn.attempt,
        turnId: prepared.turn.turnId,
        outcome: 'fail',
        requestId: `adapter-fail-${prepared.turn.turnId}`,
      }, {
        adapterResult: {
          callRef: failure.callRef || null,
          body: {
            error: {
              status: failure.status || null,
              code: failure.code || 'adapter_error',
              message: failure.message || 'adapter failed before producing a result',
              details: failure.details ?? null,
            },
          },
          failure: clone(failure),
          adapterStatus: failure.status || null,
          adapterEvidence: clone(failure.evidence || null),
        },
      });
      if (receipt.status === COLLAB_STATUSES.REJECTED) {
        await this.#markEffectUnknown(
          runId,
          prepared,
          new Error(`known adapter failure was rejected: ${receipt.code}`),
          failure,
        );
      }
      return receipt;
    } catch (persistenceError) {
      await this.#markEffectUnknown(runId, prepared, persistenceError, failure);
      return null;
    }
  }

  async #releaseCloseInProgressDispatch(runId, prepared, adapterResult = null) {
    let released = false;
    let blocked = null;
    await this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const pausedForClose = (
        run.status === 'blocked'
        && scheduler.blocked?.code === 'close_in_progress'
      );
      const pausingForClose = (
        adapterResult !== null
        && run.status === 'active'
        && !scheduler.blocked
      );
      if (
        (!pausedForClose && !pausingForClose)
        || !this.#dispatchReservationCurrentState(state, runId, prepared)
      ) {
        return { state, events: [] };
      }
      const turnIndex = run.turns.findIndex((turn) => (
        turn.turnId === prepared.turn.turnId
        && turn.dispatchId === prepared.turn.dispatchId
        && turn.status === 'active'
      ));
      if (turnIndex < 0) return { state, events: [] };
      const turn = run.turns[turnIndex];
      const node = nodeOf(run, turn.nodeId);
      if (
        !node
        || node.status !== 'running'
        || node.attempt !== turn.attempt
      ) {
        return { state, events: [] };
      }

      const intentIndex = scheduler.dispatchIntents.findIndex((intent) => (
        intent.turnId === turn.turnId
        && intent.dispatchId === turn.dispatchId
      ));
      releaseTurnSlot(run, turn);
      run.turns.splice(turnIndex, 1);
      if (intentIndex >= 0) scheduler.dispatchIntents.splice(intentIndex, 1);
      scheduler.turnCounter = Math.max(0, scheduler.turnCounter - 1);

      node.status = 'pending';
      node.attempt = Math.max(0, turn.attempt - 1);
      node.wait = null;
      node.wakePending = messageForParticipant(
        run,
        node.participantId,
      ).length > 0;
      if (pausedForClose) {
        blocked = clone(scheduler.blocked);
      } else {
        blocked = setBlocked(
          run,
          'close_in_progress',
          adapterResult?.message
            || 'the managed session cannot start a turn while close is in progress',
          {
            continueCondition: 'resume after the in-flight session close settles',
            now: this.now(),
          },
        );
        scheduler.blocked = clone(blocked);
      }
      released = true;
      return {
        state,
        events: [{
          type: pausedForClose
            ? 'dispatch_released_for_close_pause'
            : 'dispatch_paused',
          turnId: turn.turnId,
          nodeId: node.nodeId,
          code: 'close_in_progress',
        }],
      };
    });
    return { released, blocked };
  }

  async #persistPermissionRequired(runId, prepared, outcome) {
    await this.store.transact(runId, {}, (state) =>
      this.#recordPermissionRequired(state, prepared, outcome)
    );
  }

  #recordPermissionRequired(state, prepared, {
    adapterResult,
    approvalReceipt,
    session,
    sessionFacts,
  }) {
    const approvals = approvalReceipt?.ok ? approvalReceipt.approvals || [] : [];
    let permissionError = approvalReceipt?.ok
      ? null
      : {
          code: approvalReceipt?.code || 'permission_binding_unavailable',
          message: approvalReceipt?.message || 'permission binding is unavailable',
        };
    const run = state.run;
    const scheduler = ensureSchedulerState(run);
    const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
    const node = nodeOf(run, prepared.node.nodeId);
    const callRefBinding = turn
      ? bindTurnCallRef(run, turn, adapterResult?.callRef)
      : { ok: false, message: 'permission turn is no longer present', callRef: null };
    if (!callRefBinding.ok) {
      permissionError = {
        code: 'permission_binding_unavailable',
        message: callRefBinding.message,
      };
    }
    if (scheduler.sessionHandles[prepared.sessionKey] && session) {
      scheduler.sessionHandles[prepared.sessionKey] = clone(
        this.runtime.sessionRecord(session),
      );
    }
    if (turn) {
      releaseTurnSlot(run, turn);
      turn.status = 'permission_required';
      turn.permissionStatus = approvals.length > 0 ? 'pending' : 'unverifiable';
      turn.permissionRequests = approvalReceipt?.ok
        ? visiblePermissionRequests(
          turn,
          adapterResult.permissionRequests,
          [
            ...pendingApprovalsForTurn(run, prepared.turn.turnId),
            ...approvals,
          ],
        )
        : clone(adapterResult.permissionRequests || []);
      turn.permissionError = permissionError ? clone(permissionError) : null;
      turn.adapterStatus = adapterResult.status || null;
      turn.adapterCallRef = adapterResult.callRef || null;
      turn.callRef = callRefBinding.callRef || turn.callRef || null;
      turn.adapterEvidence = clone(adapterResult.evidence || null);
      Object.assign(turn, clone(sessionFacts || {}));
    }
    if (node) {
      node.status = 'permission_required';
      node.wait = {
        turnId: prepared.turn.turnId,
        attempt: prepared.turn.attempt,
        waitingOn: ['user'],
        since: new Date(this.now()).toISOString(),
      };
    }
    if (approvals.length > 0) {
      run.pendingApprovals = {
        ...(run.pendingApprovals || {}),
        ...Object.fromEntries(
          approvals.map((approval) => [approval.approvalId, clone(approval)]),
        ),
      };
    }
    const blocked = setBlocked(
      run,
      approvalReceipt?.ok ? 'permission_required' : 'permission_binding_unavailable',
      approvalReceipt?.ok
        ? `node ${prepared.node.nodeId} is waiting for exact user approval`
        : permissionError.message,
      {
        approvalIds: approvals.map((approval) => approval.approvalId),
        continueCondition: approvalReceipt?.ok
          ? 'authorize the exact official request before the provider can continue'
          : 'restore trusted durable startGrant/userId and a verifiable provider permission transport',
        now: this.now(),
      },
    );
    scheduler.blocked = clone(blocked);
    return {
      state,
      events: [{
        type: 'permission_required',
        turnId: prepared.turn.turnId,
        approvalIds: approvals.map((approval) => approval.approvalId),
        code: blocked.code,
      }],
    };
  }

  #dispatchReservationCurrentState(state, runId, prepared) {
    const run = state.run;
    const scheduler = ensureSchedulerState(run);
    const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
    const node = nodeOf(run, prepared.node.nodeId);
    const participant = participantOf(run, prepared.participant.participantId);
    return run.runId === runId
      && run.controlRoot === prepared.controlRoot
      && !cancellationCommitted(state, turn, node)
      && !cancellationRequested(state, turn, node)
      && turn?.status === 'active'
      && turn.dispatchId === prepared.turn.dispatchId
      && turn.nodeId === prepared.turn.nodeId
      && turn.nodeRevision === prepared.turn.nodeRevision
      && turn.participantId === prepared.turn.participantId
      && turn.attempt === prepared.turn.attempt
      && turn.sessionKey === prepared.turn.sessionKey
      && node?.status === 'running'
      && node.nodeRevision === prepared.node.nodeRevision
      && node.participantId === prepared.node.participantId
      && node.attempt === prepared.turn.attempt
      && participant?.participantId === prepared.participant.participantId
      && participant.adapterId === prepared.participant.adapterId
      && scheduler.executionSlots[turn.sessionKey] === turn.turnId;
  }

  #dispatchStillCurrentState(state, runId, prepared) {
    return state.run.status === 'active'
      && this.#dispatchReservationCurrentState(state, runId, prepared);
  }

  async #dispatchStillCurrent(runId, prepared) {
    const recovered = await this.store.recover(runId);
    return this.#dispatchStillCurrentState(recovered.state, runId, prepared);
  }

  #newCleanupClaim(at = this.now()) {
    const claimedAt = new Date(at).toISOString();
    return {
      attemptId: randomUUID(),
      fence: randomUUID(),
      claimedAt,
      leaseUntil: new Date(at + this.cleanupLeaseMs).toISOString(),
    };
  }

  async #writeAbandonmentJournal({
    runId,
    prepared,
    session,
    workspaceReceipt,
    reason,
  }) {
    return this.store.transact(runId, {}, (state) => {
      const cleanupId = randomUUID();
      const claim = this.#newCleanupClaim(this.now());
      const createdAt = claim.claimedAt;
      const scheduler = ensureSchedulerState(state.run);
      scheduler.abandonedDispatches = Array.isArray(scheduler.abandonedDispatches)
        ? scheduler.abandonedDispatches
        : [];
      const record = {
        cleanupId,
        turnId: prepared.turn.turnId,
        nodeId: prepared.node.nodeId,
        participantId: prepared.participant.participantId,
        adapterId: prepared.participant.adapterId,
        reason,
        createdAt,
        updatedAt: createdAt,
        attempts: 1,
        claim: {
          ...claim,
          status: 'active',
        },
        session: this.runtime.sessionCleanupRef(
          runId,
          prepared.participant.participantId,
          session,
          {
            runId,
            nodeId: prepared.node.nodeId,
            turnId: prepared.turn.turnId,
            adapterId: prepared.participant.adapterId,
            participantId: prepared.participant.participantId,
          },
        ),
        workspace: this.runtime.workspaceRecord(workspaceReceipt?.workspace || null),
        cleanup: {
          status: 'pending',
          attemptId: claim.attemptId,
          fence: claim.fence,
          startedAt: createdAt,
          completedAt: null,
          session: session ? { status: 'pending' } : null,
          workspace: workspaceReceipt?.workspace ? { status: 'pending' } : null,
          error: null,
        },
      };
      scheduler.abandonedDispatches.push(record);
      return {
        state,
        events: [{
          type: 'dispatch_cleanup_pending',
          cleanupId,
          attemptId: claim.attemptId,
          fence: claim.fence,
          turnId: prepared.turn.turnId,
          nodeId: prepared.node.nodeId,
          reason,
        }],
        result: {
          cleanupId,
          attemptId: claim.attemptId,
          fence: claim.fence,
        },
      };
    });
  }

  async #updateAbandonmentJournal(runId, {
    cleanupId,
    attemptId,
    fence,
    cleanup,
  }) {
    const updatedAt = new Date(this.now()).toISOString();
    return this.store.transact(runId, {}, (state) => {
      const scheduler = ensureSchedulerState(state.run);
      const record = (scheduler.abandonedDispatches || []).find(
        (item) => item.cleanupId === cleanupId,
      );
      if (!record) {
        throw Object.assign(
          new Error(`abandoned dispatch ${cleanupId} is missing`),
          { code: 'dispatch_cleanup_missing' },
        );
      }
      if (
        record.claim?.attemptId !== attemptId
        || record.claim?.fence !== fence
      ) {
        return {
          state,
          events: [],
          result: {
            accepted: false,
            code: 'cleanup_attempt_stale',
            record: clone(record),
          },
        };
      }
      if (record.cleanup?.status === 'completed') {
        return {
          state,
          events: [],
          result: {
            accepted: false,
            code: 'cleanup_completed_terminal',
            record: clone(record),
          },
        };
      }
      record.updatedAt = updatedAt;
      record.claim = {
        ...record.claim,
        status: cleanup.status,
        leaseUntil: null,
        releasedAt: updatedAt,
      };
      record.cleanup = {
        ...clone(cleanup),
        attemptId,
        fence,
        completedAt: updatedAt,
      };
      if (cleanup.session?.ok === true) {
        record.session = {
          ...(record.session || {}),
          closed: true,
        };
      }
      if (cleanup.workspace?.ok === true) {
        record.workspace = cleanup.workspace.worktree
          ? clone(cleanup.workspace.worktree)
          : {
              ...(record.workspace || {}),
              status: 'released',
              releasedAt: updatedAt,
            };
      }
      const eventType = cleanup.status === 'completed'
        ? 'dispatch_cleanup_completed'
        : cleanup.status === 'recovery_required'
          ? 'dispatch_cleanup_recovery_required'
          : 'dispatch_cleanup_retryable';
      return {
        state,
        result: {
          accepted: true,
          code: null,
          record: clone(record),
        },
        events: [{
          type: eventType,
          cleanupId,
          attemptId,
          fence,
          turnId: record.turnId,
          nodeId: record.nodeId,
        }, {
          type: 'dispatch_abandoned',
          cleanupId,
          attemptId,
          fence,
          turnId: record.turnId,
          nodeId: record.nodeId,
          reason: record.reason,
          cleanup: clone(cleanup),
        }],
      };
    });
  }

  async #recordLateCleanupResume(runId, record, {
    resumeGeneration,
    settlement,
  }) {
    const late = settlement?.lateResume || null;
    const lateEvidence = settlement?.evidence?.late === true
      ? settlement.evidence
      : null;
    if (!late && !lateEvidence) return null;
    const close = late?.close || null;
    const closeStatus = close?.ok === true
      ? (close.status || 'closed')
      : (
          lateEvidence?.closeStatus
          || close?.code
          || 'late_resume_settlement_failed'
        );
    const diagnostic = {
      type: 'late_resume_settled',
      cleanupId: record.cleanupId,
      attemptId: record.claim?.attemptId || null,
      fence: record.claim?.fence || null,
      resumeGeneration,
      closeStatus,
      message: settlement?.message || null,
      code: settlement?.code || lateEvidence?.code || null,
      settledAt: new Date(this.now()).toISOString(),
    };
    return this.store.transact(runId, {}, (state) => {
      const scheduler = ensureSchedulerState(state.run);
      const current = (scheduler.abandonedDispatches || []).find(
        (item) => item.cleanupId === record.cleanupId,
      );
      if (!current) return { state, events: [] };
      current.lateResumeDiagnostics = Array.isArray(current.lateResumeDiagnostics)
        ? current.lateResumeDiagnostics
        : [];
      current.lateResumeDiagnostics.push(clone(diagnostic));
      return {
        state,
        events: [{
          type: 'dispatch_cleanup_late_resume_settled',
          cleanupId: record.cleanupId,
          attemptId: diagnostic.attemptId,
          fence: diagnostic.fence,
          resumeGeneration,
          closeStatus,
        }],
      };
    });
  }

  async #boundedCleanup(promise, code, message) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error(message), { code }));
          }, this.cleanupTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async #performAbandonedCleanup(runId, record, adapter, run = null) {
    const cleanup = {
      status: 'pending',
      attemptId: record.claim?.attemptId || null,
      fence: record.claim?.fence || null,
      startedAt: new Date(this.now()).toISOString(),
      completedAt: null,
      session: clone(record.cleanup?.session || null),
      workspace: clone(record.cleanup?.workspace || null),
      error: null,
    };
    if (record.session && cleanup.session?.ok !== true) {
      if (!adapter) {
        cleanup.session = {
          ok: false,
          code: 'session_recovery_required',
          message: 'the original session adapter is unavailable for cleanup recovery',
          retryable: false,
          recoveryRequired: true,
          evidence: { causeCode: 'session_adapter_unavailable' },
        };
      } else {
        let resumeTask = null;
        let resumeGeneration = null;
        try {
          const currentRun = run || (await this.store.recover(runId)).state.run;
          const scheduler = ensureSchedulerState(currentRun);
          const durableParticipants = cleanupParticipantSourcesOf(
            currentRun,
            record.participantId,
          );
          const participant = durableParticipants[0]?.participant || null;
          const node = nodeOf(currentRun, record.nodeId);
          const liveSession = this.runtime.liveSession(runId, record.participantId);
          if (!liveSession) {
            const turn = (currentRun.turns || []).find(
              (item) => item.turnId === record.turnId,
            ) || null;
            const workspaceHandle = scheduler.workspaceHandles?.[record.nodeId] || null;
            const durableSession = scheduler.sessionHandles?.[
              turn?.sessionHandleKey || turn?.sessionKey
            ] || null;
            const workspace = record.workspace
              || node?.workspace
              || workspaceHandle?.workspace
              || turn?.workspace
              || null;
            const executionFence = workspaceHandle?.executionFence
              || record.workspace?.executionFence
              || turn?.executionFence
              || null;
            const capabilityBinding = record.session?.capabilityBinding
              || durableSession?.capabilityBinding
              || null;
            const permissionProfile = record.session?.permissionProfile
              || durableSession?.permissionProfile
              || null;
            const configurationSource = record.session?.configurationSource
              || durableSession?.configurationSource
              || null;
            const executionFenceBinding = record.session?.executionFenceBinding
              || durableSession?.executionFenceBinding
              || null;
            const context = {
              controlRoot: currentRun.controlRoot,
              runId,
              nodeId: record.nodeId,
              turnId: record.turnId,
              attemptId: record.claim?.attemptId || null,
              fence: record.claim?.fence || null,
              participantId: record.participantId,
              participant: participant ? clone(participant) : null,
              durableParticipants: clone(durableParticipants),
              journalAdapterId: record.adapterId,
              journalParticipantId: record.participantId,
              node: clone(node || {
                nodeId: record.nodeId,
                participantId: record.participantId,
                role: null,
              }),
              role: node?.role
                || participant?.role
                || record.session?.role
                || durableSession?.role
                || null,
              cwd: workspace?.path || null,
              model: node?.model
                || participant?.model
                || record.session?.model
                || durableSession?.model
                || null,
              effort: node?.effort
                || participant?.effort
                || record.session?.effort
                || durableSession?.effort
                || null,
              permissionProfile,
              capabilityBinding: clone(capabilityBinding),
              configurationSource: clone(configurationSource),
              writeScope: Array.isArray(node?.writeScope)
                ? [...node.writeScope]
                : (Array.isArray(participant?.writeScope) ? [...participant.writeScope] : []),
              userId: currentRun.userId || null,
              grantVersion: node?.grantVersion || currentRun.grantVersion || 1,
              executionFence,
              executionFenceBinding: clone(executionFenceBinding),
              cleanupTimeoutMs: this.cleanupTimeoutMs,
            };
            resumeGeneration = [
              record.claim?.attemptId || 'legacy',
              record.claim?.fence || 'legacy',
            ].join(':');
            resumeTask = this.runtime.resumeSessionForCleanup(
              adapter,
              record.session,
              {
                ...context,
                resumeGeneration,
              },
            );
            const resumed = await this.#boundedCleanup(
              resumeTask,
              'session_recovery_timeout',
              `session recovery for ${record.participantId} timed out`,
            );
            if (!resumed.ok) {
              cleanup.session = {
                ok: false,
                code: 'session_recovery_required',
                message: resumed.message || 'the persisted session could not be rehydrated',
                retryable: false,
                recoveryRequired: true,
                evidence: clone(resumed.evidence || null),
              };
            } else {
              cleanup.session = await this.runtime.closeSession(
                adapter,
                resumed.session,
                {
                  runId,
                  participantId: record.participantId,
                  timeoutMs: this.cleanupTimeoutMs,
                },
              );
            }
          } else {
            const resolvedIdentity = this.runtime.resolveCleanupSessionIdentity(
              record.session,
              {
                adapter,
                participants: durableParticipants,
                participantId: record.participantId,
                journalAdapterId: record.adapterId,
                journalParticipantId: record.participantId,
              },
            );
            if (!resolvedIdentity.ok) {
              cleanup.session = {
                ok: false,
                code: 'session_recovery_required',
                message:
                  resolvedIdentity.message || 'the cleanup adapter identity is unavailable',
                retryable: false,
                recoveryRequired: true,
                evidence: clone(resolvedIdentity.evidence || null),
              };
            } else {
              const identityMismatch = this.runtime.cleanupSessionIdentityMismatch(
                resolvedIdentity.ref,
                liveSession,
                { allowMissingAdapterId: true },
              );
              cleanup.session = identityMismatch
                ? {
                  ok: false,
                  code: 'session_recovery_required',
                  message:
                    `the live cleanup session does not match persisted ${identityMismatch.field}`,
                  retryable: false,
                  recoveryRequired: true,
                  evidence: {
                    mismatchedField: identityMismatch.field,
                    expected: identityMismatch.expected,
                    actual: identityMismatch.actual,
                  },
                  }
                : await this.runtime.closeSession(
                    adapter,
                    liveSession,
                    {
                      runId,
                      participantId: record.participantId,
                      timeoutMs: this.cleanupTimeoutMs,
                    },
                  );
            }
          }
        } catch (error) {
          if (
            error?.code === 'session_recovery_timeout'
            && resumeTask
            && resumeGeneration
          ) {
            this.runtime.invalidateCleanupResume(
              runId,
              record.participantId,
              resumeGeneration,
            );
            resumeTask.then(
              (settlement) => this.#recordLateCleanupResume(runId, record, {
                resumeGeneration,
                settlement,
              }),
              (lateError) => this.#recordLateCleanupResume(runId, record, {
                resumeGeneration,
                settlement: {
                  status: 'recovery_required',
                  code: lateError?.code || 'late_resume_failed',
                  message: lateError?.message || String(lateError),
                  evidence: {
                    late: true,
                    closeStatus: 'unavailable',
                  },
                },
              }),
            ).catch(() => {});
          }
          cleanup.session = {
            ok: false,
            code: error?.code === 'session_recovery_timeout'
              ? 'session_recovery_required'
              : (error?.code || 'session_recovery_required'),
            message: error?.message || String(error),
            retryable: false,
            recoveryRequired: true,
            evidence: {
              causeCode: error?.code || 'session_recovery_failed',
            },
          };
        }
      }
    }
    if (record.workspace && cleanup.workspace?.ok !== true) {
      const release = this.worktreeManager?.releaseWriterWorktree;
      if (typeof release !== 'function') {
        cleanup.workspace = {
          ok: false,
          code: 'workspace_release_unavailable',
          message: 'the workspace manager cannot release the abandoned dispatch workspace',
        };
      } else {
        try {
          cleanup.workspace = await this.#boundedCleanup(
            Promise.resolve().then(() => release.call(this.worktreeManager, {
              runId,
              nodeId: record.nodeId,
            })),
            'workspace_release_timeout',
            `workspace release for ${record.nodeId} timed out`,
          );
        } catch (error) {
          cleanup.workspace = {
            ok: false,
            code: error?.code || 'workspace_release_failed',
            message: error?.message || String(error),
          };
        }
      }
    }
    const receipts = [cleanup.session, cleanup.workspace].filter(Boolean);
    const completed = receipts.every((receipt) => receipt.ok === true);
    const recoveryRequired = !completed
      && receipts.some((receipt) => receipt.recoveryRequired === true || receipt.retryable === false);
    cleanup.status = completed
      ? 'completed'
      : recoveryRequired
        ? 'recovery_required'
        : 'retryable';
    cleanup.retryable = cleanup.status === 'retryable';
    cleanup.recoveryRequired = cleanup.status === 'recovery_required';
    cleanup.completedAt = completed || recoveryRequired
      ? new Date(this.now()).toISOString()
      : null;
    const failed = receipts.find((receipt) => receipt.ok !== true);
    cleanup.error = failed
      ? {
          code: failed.code || 'cleanup_failed',
          message: failed.message || 'dispatch cleanup did not complete',
        }
      : null;
    return cleanup;
  }

  async #abandonDispatch({
    runId,
    prepared,
    adapter = null,
    session = null,
    workspaceReceipt = null,
    reason,
  }) {
    const journal = await this.#writeAbandonmentJournal({
      runId,
      prepared,
      session,
      workspaceReceipt,
      reason,
    });
    const recovered = await this.store.recover(runId);
    const record = recovered.state.run.scheduler.abandonedDispatches.find(
      (item) => item.cleanupId === journal.cleanupId,
    );
    const cleanup = await this.#performAbandonedCleanup(
      runId,
      record,
      adapter,
      recovered.state.run,
    );
    const updated = await this.#updateAbandonmentJournal(runId, {
      ...journal,
      cleanup,
    });
    return updated.record.cleanup;
  }

  async retryAbandonedDispatch(runId, cleanupId) {
    const claimed = await this.store.transact(runId, {}, (state) => {
      const now = this.now();
      const claim = this.#newCleanupClaim(now);
      const scheduler = ensureSchedulerState(state.run);
      const record = scheduler.abandonedDispatches.find(
        (item) => item.cleanupId === cleanupId,
      );
      if (!record) {
        return {
          state,
          result: { status: 'missing', record: null },
        };
      }
      if (['completed', 'recovery_required'].includes(record.cleanup?.status)) {
        return {
          state,
          result: { status: 'terminal', record: clone(record) },
        };
      }
      const leaseUntil = Date.parse(record.claim?.leaseUntil || '');
      if (
        record.cleanup?.status === 'pending'
        && Number.isFinite(leaseUntil)
        && leaseUntil > now
      ) {
        return {
          state,
          result: {
            status: 'busy',
            record: clone(record),
            leaseUntil: record.claim.leaseUntil,
          },
        };
      }
      record.attempts = (record.attempts || 0) + 1;
      record.updatedAt = claim.claimedAt;
      record.claim = {
        ...claim,
        status: 'active',
      };
      record.cleanup = {
        ...record.cleanup,
        status: 'pending',
        attemptId: claim.attemptId,
        fence: claim.fence,
        startedAt: record.updatedAt,
        completedAt: null,
        error: null,
      };
      return {
        state,
        result: {
          status: 'claimed',
          record: clone(record),
        },
        events: [{
          type: 'dispatch_cleanup_retry_started',
          cleanupId,
          attemptId: claim.attemptId,
          fence: claim.fence,
          attempt: record.attempts,
        }],
      };
    });
    if (claimed.status === 'missing') {
      return rejected(
        'retry_cleanup',
        'dispatch_cleanup_missing',
        `abandoned dispatch ${cleanupId} is missing`,
      );
    }
    if (claimed.status === 'terminal') return clone(claimed.record);
    if (claimed.status === 'busy') {
      return rejected(
        'retry_cleanup',
        'cleanup_claim_busy',
        `abandoned dispatch ${cleanupId} already has an active cleanup claim`,
        { leaseUntil: claimed.leaseUntil },
      );
    }
    const currentRun = (await this.store.recover(runId)).state.run;
    const participantSources = cleanupParticipantSourcesOf(
      currentRun,
      claimed.record.participantId,
    );
    const participantAdapterIds = [
      ...new Set(
        participantSources
          .map(({ participant }) => participant.adapterId)
          .filter((adapterId) => typeof adapterId === 'string' && adapterId),
      ),
    ];
    const adapterIdHint = participantAdapterIds.length === 1
      ? participantAdapterIds[0]
      : claimed.record.adapterId;
    const adapter = adapterIdHint
      ? this.#adapter({
          participantId: claimed.record.participantId,
          adapterId: adapterIdHint,
        })
      : null;
    const record = claimed.record;
    const cleanup = await this.#performAbandonedCleanup(
      runId,
      record,
      adapter,
      currentRun,
    );
    const updated = await this.#updateAbandonmentJournal(runId, {
      cleanupId,
      attemptId: record.claim.attemptId,
      fence: record.claim.fence,
      cleanup,
    });
    if (!updated.accepted) {
      return rejected(
        'retry_cleanup',
        updated.code,
        updated.code === 'cleanup_attempt_stale'
          ? `cleanup attempt ${record.claim.attemptId} is no longer current`
          : `cleanup ${cleanupId} already reached a terminal result`,
        { currentAttemptId: updated.record.claim?.attemptId || null },
      );
    }
    return clone(updated.record);
  }

  async #startTurnInRunLock({
    runId,
    prepared,
    adapter,
    session,
    input,
    artifactInput,
  }) {
    let resolveEffectStarted;
    let resolveEffectSettled;
    const effectStarted = new Promise((resolve) => {
      resolveEffectStarted = resolve;
    });
    const effectSettled = new Promise((resolve) => {
      resolveEffectSettled = resolve;
    });
    let effectResult = null;
    let effectDidStart = false;
    const admitted = await this.store.withRunEffect(runId, async ({ state, assertOwned }) => {
      if (!this.#dispatchStillCurrentState(state, runId, prepared)) return false;
      await assertOwned();
      if (!this.#dispatchStillCurrentState(state, runId, prepared)) return false;
      effectResult = this.runtime.startTurn(adapter, session, input, {
        artifactInput,
        onEffectStart: () => {
          effectDidStart = true;
          resolveEffectStarted();
        },
      });
      effectResult.then(resolveEffectSettled, resolveEffectSettled);
      await Promise.race([effectStarted, effectSettled]);
      return true;
    });
    if (!admitted || !effectResult) return { admitted: false, result: null };
    return {
      admitted: true,
      result: await effectResult,
      effectStarted: effectDidStart,
    };
  }

  async #guardDispatch(runId, prepared) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    let rootBinding = null;
    if (run.mode === 'worktree') {
      const current = await assertRootBindingCurrent({
        controlRoot: run.controlRoot,
        runId,
        task: run.task,
      });
      rootBinding = current.binding;
    }
    const participant = participantOf(run, prepared.node.participantId);
    const node = nodeOf(run, prepared.node.nodeId);
    const selection = participant
      ? await this.#selectAdapter(participant, { node })
      : {
          ok: false,
          code: COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
          message: `node ${prepared.node.nodeId} has no bound participant`,
        };
    if (!selection.ok) {
      throw Object.assign(
        new Error(selection.message),
        { code: selection.code },
      );
    }
    if (typeof this.authorizeDispatch === 'function') {
      const verdict = await this.authorizeDispatch({
        run: clone(run),
        node: clone(prepared.node),
        participant: clone(prepared.participant),
        inputSnapshot: clone(prepared.inputSnapshot),
      });
      if (verdict === false) {
        const error = new Error('dispatch authorization hook rejected the turn');
        error.code = 'dispatch_unauthorized';
        throw error;
      }
    }
    if (!await this.#dispatchStillCurrent(runId, prepared)) return null;
    if (rootBinding) {
      const bound = await this.store.transact(runId, {}, (state) => {
        state.run.baseSha = rootBinding.baseSha;
        state.run.executionRoot = rootBinding.executionRoot;
        state.run.executionBranch = rootBinding.executionBranch;
        state.run.expectedHead ||= rootBinding.baseSha;
        return {
          state,
          events: [{ type: 'workspace_binding_applied' }],
        };
      });
      return {
        run: clone(bound.run),
        state: bound,
        adapterSelection: selection,
        rootBinding: clone(rootBinding),
      };
    }
    return { run, state: recovered.state, adapterSelection: selection, rootBinding };
  }

  async #blockAdapterUnavailable(runId, nodeId, participant, failure) {
    let blocked = null;
    await this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const node = nodeOf(run, nodeId);
      if (node) node.wait = null;
      blocked = setBlocked(
        run,
        COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
        failure?.message || `no verified adapter is available for node ${nodeId}`,
        {
          continueCondition: 'bind a unique verified adapter capability to the participant, then replan or resume',
          now: this.now(),
        },
      );
      scheduler.blocked = clone(blocked);
      return {
        state,
        events: [{
          type: 'dispatch_capability_blocked',
          nodeId,
          participantId: participant?.participantId || null,
          adapterId: participant?.adapterId || null,
          code: COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
        }],
      };
    });
    return blocked;
  }

  async #blockTrustedStateFailure(runId, failure, prepared = null) {
    let blocked = null;
    await this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const turn = prepared
        ? run.turns.find((item) => item.turnId === prepared.turn.turnId)
        : null;
      const node = prepared ? nodeOf(run, prepared.node.nodeId) : null;
      if (turn) {
        turn.status = 'stale';
        releaseTurnSlot(run, turn);
      }
      if (node) node.status = 'pending';
      blocked = setBlocked(
        run,
        failure?.code || 'runtime_state_corrupt',
        failure?.message || 'trusted collaboration state could not be captured',
        {
          continueCondition: 'repair the persisted run authorization and resume with a freshly validated trusted snapshot',
          now: this.now(),
        },
      );
      scheduler.blocked = clone(blocked);
      return {
        state,
        events: [{
          type: 'trusted_state_capture_blocked',
          turnId: turn?.turnId || null,
          nodeId: node?.nodeId || null,
          code: blocked.code,
        }],
      };
    });
    return blocked;
  }

  async #markBindingGuardFailure(runId, prepared, error) {
    await this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
      const node = nodeOf(run, prepared.node.nodeId);
      if (turn) {
        turn.status = 'stale';
        releaseTurnSlot(run, turn);
      }
      if (node) node.status = 'pending';
      const blocked = setBlocked(
        run,
        error?.code || 'dispatch_unauthorized',
        error?.message || String(error),
        {
          continueCondition: error?.code === COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED
            ? 'bind a unique verified adapter capability to the participant, then replan or resume'
            : 'verify the current root-task binding generation, then resume or revise the plan',
          now: this.now(),
        },
      );
      scheduler.blocked = clone(blocked);
      return {
        state,
        events: [{
          type: 'dispatch_blocked',
          turnId: prepared.turn.turnId,
          code: blocked.code,
        }],
      };
    });
  }

  async #recordInitiatorReply(runId, prepared, adapterResult, session) {
    return this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
      if (turn?.status !== 'active' || state.cancelling) return { state, events: [] };
      const callRefBinding = bindTurnCallRef(run, turn, adapterResult?.callRef);
      if (!callRefBinding.ok) {
        throw Object.assign(
          new Error(callRefBinding.message),
          { code: COLLAB_ERROR_CODES.STALE_TURN },
        );
      }

      const initiator = run.managedInitiator;
      const offered = turn.inputSnapshot;
      const official = adapterResult.evidence?.turn;
      const reply = adapterResult.ok === true
        && official?.turnId === turn.turnId
        && adapterResult.callRef
        ? normalizeInitiatorReply(adapterResult.body, run, turn)
        : { ok: false, message: 'current official initiator result is required' };
      turn.status = reply.ok ? 'completed' : 'failed';
      turn.callRef = callRefBinding.callRef || null;
      turn.finishedAt = new Date(this.now()).toISOString();
      turn.adapterEvidence = clone(adapterResult.evidence || null);
      if (session) {
        scheduler.sessionHandles[prepared.sessionKey] = this.runtime.sessionRecord(session);
      }
      releaseTurnSlot(run, turn);
      initiator.node.status = reply.ok ? 'waiting' : 'failed';

      if (!reply.ok) {
        setBlocked(run, 'initiator_reply_invalid', reply.message, {
          continueCondition: 'review the initiator reply and resume the run',
          now: this.now(),
        });
        return { state, events: [{ type: 'initiator_reply_invalid', turnId: turn.turnId }] };
      }
      const currentCandidate = managedInitiatorInput(run).candidate;
      if (
        !turnInputsCompatibleWithPlan(run, turn)
        || (offered.candidate && structuralJson(offered.candidate) !== structuralJson(currentCandidate))
        || offered.resultIds.some((id) => (
          !run.results.some((result) => result.resultId === id && result.status === 'accepted')
        ))
      ) {
        turn.status = 'stale';
        return { state, events: [{ type: 'initiator_input_stale', turnId: turn.turnId }] };
      }
      const ack = new Set(reply.processedMessageIds);
      for (const message of run.messages) {
        if (ack.has(message.messageId) && !message.processedByTurn) {
          message.processedByTurn = turn.turnId;
        }
      }
      if (offered.candidate) initiator.seenCandidateId = offered.candidate.candidateId;
      turn.initiatorAction = reply.action;
      return {
        state,
        events: [{
          type: 'initiator_reply_recorded',
          turnId: turn.turnId,
          messageIds: reply.processedMessageIds,
          action: reply.action?.action || null,
        }],
      };
    });
  }

  async #applyInitiatorAction(runId) {
    const { state } = await this.store.recover(runId);
    const run = state.run;
    if (!run.managedInitiator || state.cancelling || run.status === 'cancelled') return;
    const turn = run.turns?.find((item) => (
      item.purpose === 'initiator' && item.status === 'completed'
      && item.initiatorAction && !item.initiatorReceipt
    ));
    if (!turn) return;
    const request = turn.initiatorAction;
    const identity = identityFor(run, run.initiatorId);
    const receipt = this.invokeInitiatorAction
      ? await this.invokeInitiatorAction(request, identity)
      : await this[request.action](request, { identity });
    await this.store.transact(runId, {}, (current) => {
      const activeRun = current.run;
      const currentTurn = activeRun.turns.find((item) => item.turnId === turn.turnId);
      if (!currentTurn || currentTurn.initiatorReceipt) return { state: current, events: [] };
      currentTurn.initiatorReceipt = clone(receipt);
      if (
        receipt.status === COLLAB_STATUSES.REJECTED
        && !current.cancelling
        && !['completed', 'cancelled'].includes(activeRun.status)
      ) {
        activeRun.managedInitiator.node.status = 'failed';
        setBlocked(activeRun, 'initiator_action_rejected', receipt.error?.message || receipt.code, {
          continueCondition: 'review the rejected initiator action and resume the run',
          now: this.now(),
        });
      }
      return {
        state: current,
        events: [{
          type: 'initiator_action_recorded',
          turnId: turn.turnId,
          action: request.action,
          status: receipt.status,
        }],
      };
    });
  }

  async #dispatchNode(runId, nodeId) {
    const recovered = await this.store.recover(runId);
    const node = nodeOf(recovered.state.run, nodeId);
    const participant = node ? participantOf(recovered.state.run, node.participantId) : null;
    let adapterSelection = participant
      ? await this.#selectAdapter(participant, { node })
      : {
          ok: false,
          code: COLLAB_ERROR_CODES.CAPABILITY_UNSUPPORTED,
          message: `node ${nodeId} has no bound participant`,
        };
    if (!adapterSelection.ok) {
      await this.#blockAdapterUnavailable(runId, nodeId, participant, adapterSelection);
      return null;
    }
    const prepared = await this.#prepareDispatch(runId, nodeId);
    if (!prepared) return null;
    let guardedRun = null;
    try {
      const guarded = await this.#guardDispatch(runId, prepared);
      if (!guarded) {
        await this.#releaseCloseInProgressDispatch(runId, prepared);
        return null;
      }
      guardedRun = guarded.run;
      adapterSelection = guarded.adapterSelection;
      const captured = this.runtime.captureTrustedState(guarded.state);
      if (!captured?.ok) {
        const blocked = await this.#blockTrustedStateFailure(
          runId,
          captured,
          prepared,
        );
        return { trustedStateBlocked: blocked };
      }
    } catch (error) {
      await this.#markBindingGuardFailure(runId, prepared, error);
      return null;
    }
    if (!await this.#dispatchStillCurrent(runId, prepared)) {
      await this.#releaseCloseInProgressDispatch(runId, prepared);
      return null;
    }
    const adapter = adapterSelection.adapter;
    if (!adapter || !adapterOwnOperation(adapter, 'startTurn')) {
      await this.#markEffectUnknown(
        runId,
        prepared,
        new Error(`no startTurn adapter for participant ${prepared.participant.participantId}`),
      );
      return null;
    }
    await this.runtime.ensureApprovalStore({
      run: guardedRun,
      adapterId: prepared.participant.adapterId,
    });
    if (!await this.#dispatchStillCurrent(runId, prepared)) {
      await this.#releaseCloseInProgressDispatch(runId, prepared);
      return null;
    }

    const dependencyVersions = Array.isArray(prepared.inputSnapshot?.dependencyVersions)
      ? prepared.inputSnapshot.dependencyVersions
      : [];
    const acceptedArtifacts = prepared.managed
      ? null
      : dependencyVersions
          .filter((dependency) => dependency?.artifact?.artifactId && dependency?.artifact?.digest)
          .map((dependency) => ({
            nodeId: dependency.nodeId,
            nodeRevision: dependency.nodeRevision,
            resultId: dependency.resultId,
            artifactId: dependency.artifact.artifactId,
            artifactDigest: dependency.artifact.digest,
          }));
    let workspaceReceipt;
    try {
      workspaceReceipt = await this.runtime.prepareWorkspace({
        run: prepared.managed ? { ...guardedRun, mode: 'result' } : guardedRun,
        node: prepared.node,
        participant: prepared.participant,
        turn: prepared.turn,
        ...(acceptedArtifacts ? { acceptedArtifacts } : {}),
      });
    } catch (error) {
      workspaceReceipt = {
        ok: false,
        status: error?.status || 'error',
        code: error?.code || 'workspace_prepare_failed',
        message: error?.message || String(error),
        sideEffect: error?.sideEffect || 'unknown',
      };
    }
    if (!workspaceReceipt?.ok) {
      await this.#persistAdapterFailure(runId, prepared, workspaceReceipt);
      return null;
    }
    if (!await this.#dispatchStillCurrent(runId, prepared)) {
      if ((await this.#releaseCloseInProgressDispatch(runId, prepared)).released) {
        return null;
      }
      await this.#abandonDispatch({
        runId,
        prepared,
        adapter,
        workspaceReceipt,
        reason: 'workspace_prepared_after_dispatch_became_stale',
      });
      return null;
    }
    if (workspaceReceipt.workspace) {
      try {
        await this.#persistWorkspace(
          runId,
          prepared,
          workspaceReceipt.workspace,
          workspaceReceipt.executionFence,
        );
      } catch (error) {
        await this.#markEffectUnknown(runId, prepared, error, workspaceReceipt);
        return null;
      }
    }
    if (!await this.#dispatchStillCurrent(runId, prepared)) {
      if ((await this.#releaseCloseInProgressDispatch(runId, prepared)).released) {
        return null;
      }
      await this.#abandonDispatch({
        runId,
        prepared,
        adapter,
        workspaceReceipt,
        reason: 'workspace_persisted_after_dispatch_became_stale',
      });
      return null;
    }

    let session = null;
    let sessionMode = prepared.existingSession ? 'resume' : 'open';
    let historyMode = prepared.existingSession ? 'native' : 'authorized-current';
    let historyOwner = prepared.participant.participantId;
    let sessionEvidence = null;
    const sessionContext = this.runtime.sessionContext({
      run: guardedRun,
      node: prepared.node,
      participant: prepared.participant,
      workspace: workspaceReceipt.workspace,
      executionFence: workspaceReceipt.executionFence,
      adapter,
    });
    if (prepared.existingSession) {
      const resumed = await this.runtime.resumeSession(
        adapter,
        prepared.existingSession,
        sessionContext,
      );
      if (!resumed?.ok) {
        await this.#persistAdapterFailure(runId, prepared, resumed);
        return null;
      }
      if (resumed.status === 'rebuild') {
        sessionMode = 'rebuild';
        historyMode = 'authorized-current';
        session = null;
      } else {
        session = resumed.session;
        sessionMode = resumed.mode === 'resume-handle' ? 'resume-handle' : 'resume';
        historyMode = ['native_pending', 'native_resumed'].includes(session?.historyMode)
          ? 'native'
          : session?.historyMode || 'native';
        historyOwner = session?.historyOwner || historyOwner;
        sessionEvidence = session?.evidenceRef || session?.evidence || resumed.evidence || null;
      }
      if (!await this.#dispatchStillCurrent(runId, prepared)) {
        if ((await this.#releaseCloseInProgressDispatch(runId, prepared)).released) {
          return null;
        }
        await this.#abandonDispatch({
          runId,
          prepared,
          adapter,
          session,
          workspaceReceipt,
          reason: 'session_resumed_after_dispatch_became_stale',
        });
        return null;
      }
    }
    if (!session) {
      const opened = await this.runtime.openSession(adapter, sessionContext);
      if (!opened?.ok) {
        await this.#persistAdapterFailure(runId, prepared, opened);
        return null;
      }
      session = opened.session;
      sessionMode = prepared.existingSession ? 'rebuild' : 'open';
      historyMode = session?.historyMode || 'authorized-current';
      historyOwner = session?.historyOwner || historyOwner;
      sessionEvidence = session?.evidenceRef || session?.evidence || null;
      if (!await this.#dispatchStillCurrent(runId, prepared)) {
        if ((await this.#releaseCloseInProgressDispatch(runId, prepared)).released) {
          return null;
        }
        await this.#abandonDispatch({
          runId,
          prepared,
          adapter,
          session,
          workspaceReceipt,
          reason: 'session_opened_after_dispatch_became_stale',
        });
        return null;
      }
    }
    if (session) {
      try {
        await this.#persistSessionHandle(
          runId,
          prepared.sessionKey,
          this.runtime.sessionRecord(session),
          prepared.turn.turnId,
          {
            sessionMode,
            historyMode,
            historyOwner,
            sessionEvidence,
            sessionBinding: {
              adapterId: session.adapterId || adapter.adapterId || null,
              participantId: session.participantId || prepared.participant.participantId,
              role: session.role || prepared.node.role,
              cwd: session.cwd || workspaceReceipt.workspace?.path || null,
            },
          },
        );
      } catch (error) {
        await this.#markEffectUnknown(runId, prepared, error);
        return null;
      }
    }
    if (!await this.#dispatchStillCurrent(runId, prepared)) {
      if ((await this.#releaseCloseInProgressDispatch(runId, prepared)).released) {
        return null;
      }
      await this.#abandonDispatch({
        runId,
        prepared,
        adapter,
        session,
        workspaceReceipt,
        reason: 'session_persisted_after_dispatch_became_stale',
      });
      return null;
    }

    const admission = await this.#startTurnInRunLock({
      runId,
      prepared,
      adapter,
      session,
      input: {
        runId,
        controlRoot: prepared.controlRoot,
        participant: prepared.participant,
        node: prepared.node,
        role: prepared.node.role || prepared.participant.role,
        participantId: prepared.participant.participantId,
        turnId: prepared.turn.turnId,
        turn: {
          turnId: prepared.turn.turnId,
          attempt: prepared.turn.attempt,
        },
        inputSnapshot: prepared.inputSnapshot,
        authorizedInputs: prepared.authorizedInputs,
        messages: prepared.messages,
        inputRefs: prepared.node.inputRefs || [],
        sessionMode,
        managedInitiator: prepared.managed,
      },
      artifactInput: workspaceReceipt.artifactInput || null,
    });
    if (!admission.admitted) {
      if ((await this.#releaseCloseInProgressDispatch(runId, prepared)).released) {
        return null;
      }
      await this.#abandonDispatch({
        runId,
        prepared,
        adapter,
        session,
        workspaceReceipt,
        reason: 'dispatch_admission_rejected',
      });
      return null;
    }
    const adapterResult = admission.result;
    const afterAdapter = await this.store.recover(runId);
    const afterAdapterTurn = afterAdapter.state.run.turns.find(
      (turn) => turn.turnId === prepared.turn.turnId,
    );
    if (afterAdapterTurn?.status !== 'active') {
      return null;
    }

    if (adapterResult?.kind === 'effect_unknown' || adapterResult?.status === 'effect_unknown') {
      await this.#markEffectUnknown(runId, prepared, null, adapterResult);
      return null;
    }
    if (isCloseInProgressPause(adapterResult) && admission.effectStarted !== true) {
      await this.#releaseCloseInProgressDispatch(runId, prepared, adapterResult);
      return null;
    }
    if (adapterResult?.kind === 'failure') {
      await this.#persistAdapterFailure(runId, prepared, adapterResult);
      return null;
    }
    if (adapterResult?.kind === 'permission_required') {
      const approvalReceipt = await this.runtime.createPermissionApprovals({
        run: guardedRun,
        node: prepared.node,
        turn: prepared.turn,
        participant: prepared.participant,
        session,
        executionFence: workspaceReceipt.executionFence,
        permissionRequests: adapterResult.permissionRequests || [],
      });
      await this.#persistPermissionRequired(runId, prepared, {
        adapterResult,
        approvalReceipt,
        session,
        sessionFacts: {
          sessionMode,
          historyMode,
          historyOwner,
          sessionEvidence,
          adapterStatus: adapterResult.status,
          adapterCallRef: adapterResult.callRef || null,
          adapterEvidence: clone(adapterResult.evidence || null),
          permissionApprovals: this.runtime.sessionRecord(session)?.permissionApprovals || [],
        },
      });
      return null;
    }
    const outcome = adapterResult?.outcome || 'propose';
    const body = adapterResult?.body;
    const hasRelayMessage = prepared.node.title
      && adapterResult?.evidence?.turn?.turnId === prepared.turn.turnId
      && Object.hasOwn(body || {}, 'relayMessage');
    const reply = hasRelayMessage
      ? { ...adapterResult, body: body.result, relayMessage: body.relayMessage }
      : adapterResult;
    if (!prepared.managed && writesTaskTree(guardedRun, prepared.node) && outcome === 'propose') {
      const captured = await this.#captureWorktreeProposal(
        runId,
        prepared,
        reply,
        session,
      );
      return captured.ok ? captured.receipt : null;
    }
    try {
      if (prepared.managed) {
        return await this.#recordInitiatorReply(runId, prepared, adapterResult, session);
      }
      const current = await this.store.recover(runId);
      const currentTurn = current.state.run.turns.find(
        (turn) => turn.turnId === prepared.turn.turnId,
      );
      if (currentTurn?.status !== 'active') {
        return null;
      }
      const reportReceipt = await this.report({
        root: prepared.controlRoot,
        action: 'report',
        runId,
        nodeId: prepared.node.nodeId,
        attempt: prepared.turn.attempt,
        turnId: prepared.turn.turnId,
        outcome,
        requestId: `adapter-report-${prepared.turn.turnId}`,
      }, {
        adapterResult: {
          callRef: adapterResult?.callRef || null,
          body: reply?.body ?? null,
          ...(hasRelayMessage ? { relayMessage: reply.relayMessage } : {}),
          waitingOn: adapterResult?.waitingOn || [],
          adapterStatus: adapterResult?.status || null,
          adapterEvidence: adapterResult?.evidence || null,
        },
        sessionUpdate: {
          sessionKey: prepared.sessionKey,
          sessionHandle: this.runtime.sessionRecord(session),
          sessionFacts: {
            sessionMode,
            historyMode,
            historyOwner,
            sessionEvidence,
            adapterStatus: adapterResult?.status || null,
            adapterCallRef: adapterResult?.callRef || null,
            adapterEvidence: clone(adapterResult?.evidence || null),
          },
        },
      });
      if (reportReceipt.status === COLLAB_STATUSES.REJECTED) {
        await this.#markEffectUnknown(
          runId,
          prepared,
          new Error(`adapter result was rejected: ${reportReceipt.code}`),
          adapterResult,
        );
      }
      return reportReceipt;
    } catch (error) {
      if (prepared.managed) {
        const { state } = await this.store.recover(runId);
        if (state.run.turns.find((item) => item.turnId === prepared.turn.turnId)?.status !== 'active') {
          return null;
        }
      }
      await this.#markEffectUnknown(runId, prepared, error, adapterResult);
      return null;
    }
  }
}
