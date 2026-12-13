const authorizationAck = (event) => (
  event?.type === 'authorization_ack'
  || event?.type === 'authorization.ack'
);

export const recoveryEventWindow = (events, cursor = 0) => {
  const last = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const acknowledgedRequestIds = new Set(
    events
      .filter(authorizationAck)
      .map((event) => event.data?.officialRequestId)
      .filter((officialRequestId) => (
        typeof officialRequestId === 'string' && officialRequestId
      )),
  );
  return events.filter((event) => (
    event?.seq > last
    || authorizationAck(event)
    || (
      event?.type === 'permission_request'
      && !event.respondedAt
      && !event.data?.respondedAt
      && !acknowledgedRequestIds.has(event.data?.officialRequestId)
    )
  ));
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
