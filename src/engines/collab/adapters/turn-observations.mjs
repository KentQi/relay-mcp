import { randomUUID } from 'node:crypto';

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
