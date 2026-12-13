import { collabProviderEvidenceDigest } from '../permissions.mjs';

const authorizationAck = (event) => (
  event?.type === 'authorization_ack'
  || event?.type === 'authorization.ack'
);

const MAX_RECOVERY_ACK_EVIDENCE = 2;

const nonEmptyString = (value) =>
  typeof value === 'string' && value.trim() !== '';

const exactDigest = (value) =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);

const SESSION_IDENTITY_KEYS = [
  'officialRef',
  'officialSessionId',
  'sessionId',
];

const sessionIdentityValues = (data = {}) => SESSION_IDENTITY_KEYS
  .filter((key) => Object.hasOwn(data, key))
  .map((key) => data[key])
  .filter(nonEmptyString);

const validSessionIdentityFields = (data = {}) => SESSION_IDENTITY_KEYS.every(
  (key) => !Object.hasOwn(data, key)
    || data[key] === null
    || nonEmptyString(data[key]),
);

export const completeRecoveryAcknowledgement = (event) => {
  if (
    !authorizationAck(event)
    || !Number.isSafeInteger(event.seq)
    || !nonEmptyString(event.turnId)
    || !event.data
    || typeof event.data !== 'object'
    || Array.isArray(event.data)
  ) {
    return false;
  }
  const data = event.data;
  const hasSessionField = (
    Object.hasOwn(data, 'officialRef')
    || Object.hasOwn(data, 'officialSessionId')
    || Object.hasOwn(data, 'sessionId')
  );
  if (
    !nonEmptyString(data.officialRequestId)
    || !nonEmptyString(data.approvalId)
    || !nonEmptyString(data.runId)
    || !nonEmptyString(data.nodeId)
    || !nonEmptyString(data.turnId)
    || data.turnId !== event.turnId
    || !nonEmptyString(data.participantId)
    || !hasSessionField
    || !validSessionIdentityFields(data)
    || !['allow', 'deny'].includes(data.decision)
    || !exactDigest(data.actionDigest)
    || !Number.isInteger(data.grantVersion)
    || data.grantVersion < 1
    || !Number.isFinite(data.expiresAt)
  ) {
    return false;
  }
  return Boolean(collabProviderEvidenceDigest({
    ...(data.action ? { providerAction: data.action } : {}),
    ...(data.providerActionDigest !== undefined
      ? { providerActionDigest: data.providerActionDigest }
      : {}),
  })?.digest);
};

export const recoveryAcknowledgementMatches = (event, recovery) => {
  if (
    !recovery
    || !completeRecoveryAcknowledgement(event)
    || event.data?.turnId !== recovery.turnId
  ) {
    return false;
  }
  const sessionIds = new Set([
    recovery.sessionId,
    ...(Array.isArray(recovery.sessionIds) ? recovery.sessionIds : []),
  ].filter(nonEmptyString));
  if (sessionIds.size === 0) return false;
  const acknowledgementSessionIds = sessionIdentityValues(event.data);
  return (
    event.data.officialRequestId === recovery.officialRequestId
    && event.data.approvalId === recovery.approvalId
    && event.data.runId === recovery.runId
    && event.data.nodeId === recovery.nodeId
    && event.data.turnId === recovery.turnId
    && acknowledgementSessionIds.every((sessionId) => sessionIds.has(sessionId))
    && event.data.participantId === recovery.participantId
    && event.data.decision === recovery.decision
    && event.data.actionDigest === recovery.actionDigest
    && event.data.grantVersion === recovery.grantVersion
    && event.data.expiresAt === recovery.expiresAt
    && collabProviderEvidenceDigest({
      ...(event.data.action
        ? { providerAction: event.data.action }
        : {}),
      ...(event.data.providerActionDigest !== undefined
        ? { providerActionDigest: event.data.providerActionDigest }
        : {}),
    })?.digest === recovery.providerActionDigest
  );
};

export const recoveryEventWindow = (events, cursor = 0, recovery = null) => {
  const last = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const cursorIndex = events.reduce(
    (found, event, index) => (
      Number.isSafeInteger(event?.seq) && event.seq <= last
        ? index
        : found
    ),
    -1,
  );
  const currentAcks = recovery
    ? events
        .filter((event) => recoveryAcknowledgementMatches(event, recovery))
        .slice(-MAX_RECOVERY_ACK_EVIDENCE)
    : [];
  const conflictingAcks = recovery
    ? events
        .filter((event) => (
          completeRecoveryAcknowledgement(event)
          && (
            event.data.officialRequestId === recovery.officialRequestId
            || event.data.approvalId === recovery.approvalId
          )
          && !recoveryAcknowledgementMatches(event, recovery)
        ))
        .slice(-MAX_RECOVERY_ACK_EVIDENCE)
    : [];
  const currentAckEvidence = new Set([
    ...currentAcks,
    ...conflictingAcks,
  ]);
  return events.filter((event, index) => {
    const afterCursor = Number.isSafeInteger(event?.seq)
      ? event.seq > last
      : index > cursorIndex;
    if (authorizationAck(event)) {
      return recovery ? currentAckEvidence.has(event) : afterCursor;
    }
    if (event?.type === 'permission_request') {
      const consumedCandidate = (
        recovery
        && Number.isSafeInteger(recovery.providerEventSeq)
        && event.seq === recovery.providerEventSeq
      );
      return (
        afterCursor
        || consumedCandidate
        || (
          !event.respondedAt
          && !event.data?.respondedAt
        )
      );
    }
    return afterCursor;
  });
};

export const recoveryCursor = (
  read = {},
  events = [],
  cursor = 0,
) => {
  const initial = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
  const adapterCursor = [
    read.nextCursor,
    read.result?.nextCursor,
    read.data?.nextCursor,
  ].find((value) => Number.isSafeInteger(value) && value >= 0);
  return events.reduce(
    (current, event) => (
      Number.isSafeInteger(event?.seq)
        ? Math.max(current, event.seq)
        : current
    ),
    Number.isSafeInteger(adapterCursor) ? adapterCursor : initial,
  );
};

export const recoveryNextCursor = (events, cursor = 0) => (
  events.reduce(
    (current, event) => (
      Number.isSafeInteger(event?.seq)
        ? Math.max(current, event.seq)
        : current
    ),
    Number.isInteger(cursor) && cursor >= 0 ? cursor : 0,
  )
);
