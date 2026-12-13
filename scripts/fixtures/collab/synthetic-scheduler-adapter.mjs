export const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

export const createStartBarrier = (expected) => {
  const waiting = [];
  let arrived = 0;
  let released = false;
  return {
    get arrived() { return arrived; },
    get released() { return released; },
    wait() {
      arrived += 1;
      if (arrived >= expected) {
        released = true;
        for (const resolve of waiting.splice(0)) resolve();
        return Promise.resolve();
      }
      return new Promise((resolve) => waiting.push(resolve));
    },
  };
};

export const createSyntheticAdapter = ({
  adapterId,
  script = async () => ({ outcome: 'propose', body: {} }),
  barrier = null,
  resumeSupported = true,
} = {}) => {
  const events = [];
  let openCount = 0;
  let resumeCount = 0;
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  let stateProbe = null;
  let resumeError = null;

  return {
    adapterId,
    get openCount() { return openCount; },
    get resumeCount() { return resumeCount; },
    get calls() { return calls; },
    get active() { return active; },
    get maxActive() { return maxActive; },
    get events() { return [...events]; },
    getCapability() {
      return {
        adapterId,
        version: 'fixture-1',
        evidenceRef: `fixture://${adapterId}`,
        verified: true,
        operations: [
          'probe',
          'openSession',
          'resumeSession',
          'startTurn',
          'readEvents',
          'cancelTurn',
          'closeSession',
        ],
      };
    },
    setStateProbe(probe) { stateProbe = probe; },
    setResumeError(error) { resumeError = error; },
    async probe() {
      return {
        adapterId,
        verified: true,
        version: 'fixture-1',
        evidenceRef: `fixture://${adapterId}`,
        operations: ['probe', 'openSession', 'resumeSession', 'startTurn', 'readEvents', 'closeSession'],
      };
    },
    async openSession(context) {
      openCount += 1;
      events.push({ type: 'openSession', participantId: context.participant.participantId });
      return {
        handle: `session-${adapterId}-${openCount}`,
        expectedRoot: context.controlRoot,
        participantId: context.participant.participantId,
        // Real adapters bind the session to the workspace the runtime prepared.
        ...(context.cwd ? { cwd: context.cwd } : {}),
        ...(context.executionFence ? { executionFence: context.executionFence } : {}),
      };
    },
    async resumeSession(handle, expected) {
      resumeCount += 1;
      events.push({ type: 'resumeSession', handle: handle?.handle || null });
      if (!resumeSupported || resumeError) {
        const error = resumeError || new Error('native resume unavailable');
        error.code = error.code || 'native_resume_unavailable';
        throw error;
      }
      return {
        ...handle,
        expected,
        native: true,
      };
    },
    async startTurn(session, input) {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      const callRef = `call-${adapterId}-${calls}`;
      const live = {
        ...input.turn,
        adapterId,
        nodeId: input.node.nodeId,
        callRef,
      };
      session.activeTurn = live;
      events.push({
        type: 'startTurn',
        callRef,
        nodeId: input.node.nodeId,
        attempt: input.turn.attempt,
        inputSnapshot: input.inputSnapshot,
      });
      try {
        if (barrier && calls === 1) await barrier.wait();
        const result = await script({
          adapter: this,
          session,
          input,
          callRef,
          attempt: input.turn.attempt,
          nodeId: input.node.nodeId,
        });
        return {
          callRef,
          ...result,
        };
      } finally {
        if (session.activeTurn === live) session.activeTurn = null;
        active -= 1;
      }
    },
    async probeTurn(callRef) {
      events.push({ type: 'probeTurn', callRef });
      return stateProbe ? stateProbe(callRef) : { status: 'unknown' };
    },
    async readEvents() {
      return [];
    },
    async cancelTurn(turn) {
      events.push({ type: 'cancelTurn', callRef: turn.callRef || null });
      return {
        ok: true,
        status: 'terminated',
        callRef: turn.callRef || null,
        termination: {
          exited: true,
          signal: 'SIGTERM',
        },
      };
    },
    async closeSession() {
      return { ok: true };
    },
  };
};
