import { normalizeCollabRequest } from './contract.mjs';

const INBOX_BATCH = 24;
const MAX_REPLY_BYTES = 64 * 1024;
const ACTIONS = new Set(['plan', 'send', 'confirm']);

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const createManagedInitiator = (runId, binding, constraints) => {
  if (!binding) return null;
  const id = `control-${runId}`;
  const selected = [...constraints.participants, ...(constraints.allowedParticipants || [])]
    .find((item) => item.participantId === binding.adapterBinding);
  return {
    participant: {
      participantId: id,
      adapterId: binding.adapterId,
      adapterBinding: binding.adapterBinding,
      role: 'initiator',
      ...(selected?.model ? { model: selected.model } : {}),
      ...(selected?.effort ? { effort: selected.effort } : {}),
    },
    node: {
      nodeId: id,
      participantId: id,
      role: 'initiator',
      status: 'waiting',
      nodeRevision: 1,
      grantVersion: 1,
      writeScope: [],
    },
  };
};

// Relay accepts a candidate only after every node of the current plan revision
// completed. The scheduler marks a node completed when its result is accepted
// and resets it when a plan revision invalidates that result.
export const nodesAwaitingAcceptance = (run) =>
  (run.nodes || []).filter((node) => node.status !== 'completed');

export const managedInitiatorInput = (run) => {
  const initiator = run.managedInitiator;
  if (!initiator) return null;
  const candidate = run.candidates.find((item) => (
    item.candidateId === run.currentCandidateId
    && item.status === 'frozen'
    && item.planRevision === run.planRevision
  ));
  const acceptedResults = new Map(run.results
    .filter((result) => result.status === 'accepted')
    .map((result) => [result.resultMessageId, result]));
  const messages = run.messages.filter((message) => (
    message.recipient === run.initiatorId
    && !message.processedByTurn
    && (message.kind !== 'turn_result' || acceptedResults.has(message.messageId))
  )).slice(0, INBOX_BATCH);
  const results = messages.flatMap((message) => {
    const result = acceptedResults.get(message.messageId);
    return result ? [{
      messageId: message.messageId,
      nodeId: result.nodeId,
      nodeRevision: result.nodeRevision,
      resultId: result.resultId,
      body: result.body,
    }] : [];
  });
  const candidateInput = candidate && {
    candidateId: candidate.candidateId,
    evidenceDigest: candidate.evidenceDigest,
    planRevision: candidate.planRevision,
    integrationResultId: candidate.integrationResultId || null,
    treeSha: candidate.treeSha || null,
    acceptanceDigest: candidate.acceptanceDigest || null,
    artifactDigests: candidate.artifactDigests || [],
    resultRefs: candidate.resultRefs || [],
  };
  return {
    pending: run.planRevision === 0 || messages.length > 0
      || Boolean(candidate && candidate.candidateId !== initiator.seenCandidateId),
    messages,
    results,
    candidate: candidateInput || null,
    pendingNodes: nodesAwaitingAcceptance(run).map((node) => node.nodeId),
  };
};

export const managedInitiatorFailureIdentity = (run, turn) => {
  const initiator = run?.managedInitiator;
  if (
    !initiator?.participant
    || !initiator?.node
    || !turn
    || turn.purpose !== 'initiator'
    || turn.nodeId !== initiator.node.nodeId
    || turn.participantId !== initiator.participant.participantId
    || initiator.node.participantId !== initiator.participant.participantId
  ) {
    return null;
  }
  return {
    kind: 'managed-initiator',
    id: initiator.participant.participantId,
    participantId: initiator.participant.participantId,
    adapterId: initiator.participant.adapterId,
    nodeId: initiator.node.nodeId,
    turnId: turn.turnId,
    attempt: turn.attempt,
    authenticated: true,
    trustedChannel: true,
    source: 'scheduler',
  };
};

export const normalizeInitiatorReply = (body, run, turn) => {
  const invalid = (message) => ({ ok: false, message });
  if (
    !object(body)
    || Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_REPLY_BYTES
    || Object.keys(body).some((key) => !['action', 'processedMessageIds'].includes(key))
  ) {
    return invalid('expected a bounded reply with action and processedMessageIds');
  }
  const offered = turn.inputSnapshot.messageIds;
  const ack = body.processedMessageIds;
  if (
    !Array.isArray(ack)
    || ack.length !== offered.length
    || new Set(ack).size !== offered.length
    || ack.some((id) => !offered.includes(id))
  ) {
    return invalid('acknowledged messages must match this turn’s input snapshot');
  }
  if (body.action === null && turn.inputSnapshot.planRevision > 0) {
    return { ok: true, processedMessageIds: ack, action: null };
  }
  const action = body.action;
  if (
    !object(action)
    || !ACTIONS.has(action.action)
    || ['root', 'runId', 'requestId'].some((key) => Object.hasOwn(action, key))
  ) {
    return invalid('managed initiator action must be plan, send, or confirm for its own run');
  }
  if (turn.inputSnapshot.planRevision === 0 && action.action !== 'plan') {
    return invalid('the initial turn must publish a plan');
  }
  if (action.action === 'plan' && action.expectedPlanRevision !== turn.inputSnapshot.planRevision) {
    return invalid('the plan must use the offered plan revision');
  }
  if (action.action === 'send' && action.inReplyTo && !offered.includes(action.inReplyTo)) {
    return invalid('the reply target must be one of the messages offered to this turn');
  }
  if (action.action === 'confirm') {
    const candidate = turn.inputSnapshot.candidate;
    if (
      !candidate
      || candidate.candidateId !== action.candidateId
      || candidate.evidenceDigest !== action.evidenceDigest
    ) {
      return invalid('confirmation must reference the candidate offered to this turn');
    }
  }
  const normalized = normalizeCollabRequest({
    ...action,
    root: run.controlRoot,
    runId: run.runId,
    requestId: `managed-${turn.turnId}`,
  });
  if (!normalized.ok) return invalid(normalized.receipt.error?.message || 'invalid action');
  return { ok: true, processedMessageIds: ack, action: normalized.request };
};
