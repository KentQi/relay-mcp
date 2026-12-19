import { randomUUID } from 'node:crypto';

// Reserve the session before asynchronous fence checks or broker setup.
// Adapters that retire activeTurn before startTurn settles use the lease to
// release the old start without deleting a newer reservation.
export const createTurnStartGuard = (
  failure,
  start,
  sessionFor = (session) => session,
) => {
  const starting = new WeakMap();
  const startTurn = async (session, input) => {
    const owner = sessionFor(session);
    if (!owner || typeof owner !== 'object') return start(session, input);
    if (starting.has(owner)) {
      return failure('invalid_request', 'turn_in_progress', 'session already has an active turn');
    }
    const token = {};
    starting.set(owner, token);
    const release = () => {
      if (starting.get(owner) === token) starting.delete(owner);
    };
    try {
      return await start(session, input, { release });
    } finally {
      release();
    }
  };
  return { startTurn };
};

export const guardTurnStart = (failure, start, sessionFor = (session) => session) =>
  createTurnStartGuard(failure, start, sessionFor).startTurn;

// Only the adapter handling an official completion can record it. Missing
// observations (including after eviction or restart) never imply isolation.
export const createTurnObservations = () => {
  const terminal = new Map();
  const active = new WeakMap();
  return {
    bind(turn) {
      const callRef = randomUUID();
      Object.defineProperty(turn, 'callRef', { value: callRef, enumerable: true });
      active.set(turn, { callRef, turnId: turn.turnId });
    },
    finish(turn, terminalStatus, details = {}) {
      const binding = active.get(turn);
      if (!binding) return;
      active.delete(turn);
      terminal.set(binding.callRef, { ...details, turnId: binding.turnId, terminalStatus });
      if (terminal.size > 1024) terminal.delete(terminal.keys().next().value);
    },
    probeTurn(callRef) {
      const evidence = terminal.get(callRef);
      return evidence
        ? { ok: true, status: 'terminated', callRef, evidence: structuredClone(evidence) }
        : { ok: true, status: 'unknown' };
    },
  };
};
