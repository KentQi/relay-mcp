const authorizationAck = (event) => (
  event?.type === 'authorization_ack'
  || event?.type === 'authorization.ack'
);

const MAX_RECOVERY_ACK_EVIDENCE = 2;

const currentRecoveryAck = (event, recovery) => {
  if (
    !recovery
    || !authorizationAck(event)
    || event.turnId !== recovery.turnId
    || event.data?.turnId !== recovery.turnId
  ) {
    return false;
  }
  return (
    event.data?.officialRequestId === recovery.officialRequestId
    && event.data?.approvalId === recovery.approvalId
    && (
      !recovery.approvalDigest
      || !event.data?.approvalDigest
      || event.data.approvalDigest === recovery.approvalDigest
    )
  );
};

export const recoveryEventWindow = (events, cursor = 0, recovery = null) => {
  const last = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const currentAcks = recovery
    ? events
        .filter((event) => currentRecoveryAck(event, recovery))
        .slice(-MAX_RECOVERY_ACK_EVIDENCE)
    : [];
  const currentAckEvidence = new Set(currentAcks);
  return events.filter((event) => (
    (
      authorizationAck(event)
        ? (recovery ? currentAckEvidence.has(event) : event?.seq > last)
        : event?.seq > last
    )
    || (
      event?.type === 'permission_request'
      && !event.respondedAt
      && !event.data?.respondedAt
    )
  ));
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
