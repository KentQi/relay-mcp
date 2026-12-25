import {
  collabConstraintsDigest,
} from '../../../src/engines/collab/contract.mjs';
import {
  adapterOwnDataValue,
  adapterOwnOperation,
} from '../../../src/engines/collab/adapter-facade.mjs';
import {
  registeredCollabAdapterAuthority,
} from '../../../src/engines/collab/adapter-authority.mjs';
import {
  isTrustedCollabExecutionFence,
  validateCollabExecutionFenceHandle,
} from '../../../src/engines/collab/execution-fence.mjs';
import {
  FixturePolicyCollabRuntime,
} from './approval-store-harness.mjs';
import {
  schedulerFixtureAdapterAuthority,
} from './synthetic-runtime-adapter.mjs';

const clone = (value) => structuredClone(value);

const failure = (status, code, message, details = null) => ({
  kind: 'failure',
  ok: false,
  status,
  code,
  message,
  details,
});

const success = (status, details = {}) => ({
  ok: true,
  status,
  ...details,
});

const receiptLike = (value) => (
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.hasOwn(value, 'ok')
);

const normalizeAuthority = (value) => {
  const kind = adapterOwnDataValue(value, 'kind');
  const adapterId = adapterOwnDataValue(value, 'adapterId');
  const operations = adapterOwnDataValue(value, 'operations');
  if (
    typeof kind !== 'string'
    || typeof adapterId !== 'string'
    || !Array.isArray(operations)
    || operations.length === 0
  ) {
    return null;
  }
  return Object.freeze({
    kind,
    adapterId,
    operations: Object.freeze([...new Set(operations)]),
  });
};

const authorityMatches = (left, right) => (
  left
  && right
  && left.kind === right.kind
  && left.adapterId === right.adapterId
  && left.operations.length === right.operations.length
  && [...left.operations].every((operation) => right.operations.includes(operation))
);

const failureResult = (receipt, operation = 'startTurn') => ({
  kind: receipt?.status === 'effect_unknown' ? 'effect_unknown' : 'failure',
  ok: false,
  status: receipt?.status || 'error',
  code: receipt?.code || 'adapter_error',
  message: receipt?.message || `${operation} failed`,
  details: clone(receipt?.details ?? null),
  sideEffect: receipt?.sideEffect || 'none',
  evidence: receipt || null,
});

const sessionFenceFor = (session) => (
  session?.runtimeExecutionFence
  ?? session?.executionFence
  ?? null
);

const withTimeout = async (promise, timeoutMs, message) => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(message), {
            code: 'session_close_timeout',
          }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export class FixtureSchedulerRuntime extends FixturePolicyCollabRuntime {
  #fixtureAuthority(adapter) {
    return normalizeAuthority(
      registeredCollabAdapterAuthority(adapter)
      || schedulerFixtureAdapterAuthority(adapter),
    );
  }

  #isFixture(adapter) {
    return Boolean(
      !registeredCollabAdapterAuthority(adapter)
      && schedulerFixtureAdapterAuthority(adapter),
    );
  }

  sessionContext({
    adapter = null,
    ...input
  } = {}) {
    if (!adapter || !this.#isFixture(adapter)) {
      return super.sessionContext({ ...input, adapter });
    }
    return super.sessionContext({
      ...input,
      adapter: null,
      adapterAuthority: this.#fixtureAuthority(adapter),
    });
  }

  rememberLiveSession(
    runId,
    participantId,
    session,
    context = null,
    adapter = null,
    expectedAuthority = null,
  ) {
    if (!adapter || !this.#isFixture(adapter)) {
      return super.rememberLiveSession(
        runId,
        participantId,
        session,
        context,
        adapter,
        expectedAuthority,
      );
    }
    if (!runId || !participantId || !session) return session;
    const key = `${runId}\0${participantId}`;
    const authority = this.#fixtureAuthority(adapter);
    const expected = normalizeAuthority(expectedAuthority) || authority;
    if (authority && expected && authorityMatches(authority, expected)) {
      this.sessionIdentityFor(session);
      this.liveSessionAuthorities.set(session, Object.freeze({
        runId,
        participantId,
        adapter,
        authority,
        expectedAuthority: expected,
      }));
    }
    this.liveSessions.set(key, session);
    if (context?.executionFence) {
      this.liveSessionFenceBindings.set(key, Object.freeze({
        executionFence: context.executionFence,
        workspaceRoot: context.cwd || context.executionFence.workspaceRoot,
        writeScope: [...(context.writeScope || [])],
        userId: context.userId,
        grantVersion: context.grantVersion,
        authority,
      }));
    } else {
      this.liveSessionFenceBindings.delete(key);
    }
    return session;
  }

  async #fixtureSessionBound(session, {
    adapter,
    participantId,
    role,
    cwd,
    executionFence,
  }) {
    if (!session || typeof session !== 'object') {
      return failure('invalid_request', 'invalid_session', 'adapter did not return a session');
    }
    if (session.adapterId && session.adapterId !== adapter.adapterId) {
      return failure('invalid_request', 'session_adapter_mismatch', 'session belongs to another adapter');
    }
    if (session.participantId && session.participantId !== participantId) {
      return failure('invalid_request', 'session_participant_mismatch', 'session belongs to another participant');
    }
    if (session.role && role && session.role !== role) {
      return failure('invalid_request', 'session_role_mismatch', 'session role changed');
    }
    if (executionFence) {
      const observed = sessionFenceFor(session);
      if (observed !== executionFence) {
        return failure(
          'invalid_request',
          'session_fence_mismatch',
          'session did not preserve the live execution fence',
        );
      }
    }
    return success('bound', { session });
  }

  async openSession(adapter, context = {}) {
    if (!this.#isFixture(adapter)) {
      return super.openSession(adapter, context);
    }
    const authority = this.#fixtureAuthority(adapter);
    const expected = normalizeAuthority(context.expectedAdapterAuthority);
    const openSession = adapterOwnOperation(adapter, 'openSession');
    if (
      !authority
      || !openSession
      || !authority.operations.includes('openSession')
      || (expected && !authorityMatches(authority, expected))
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'fixture sessions require exact registered fixture authority',
      );
    }
    if (context.executionFence) {
      const factoryIdentity = this.factoryFenceIdentities.get(
        context.executionFence,
      );
      const checked = await validateCollabExecutionFenceHandle(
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
      if (!checked.ok) return checked;
    }
    const receipt = await openSession.call(adapter, context);
    if (receiptLike(receipt) && receipt.ok === false) return receipt;
    const session = receiptLike(receipt)
      ? receipt.session
      : receipt;
    const bound = await this.#fixtureSessionBound(session, {
      adapter,
      participantId: context.participantId,
      role: context.role,
      cwd: context.cwd,
      executionFence: context.executionFence,
    });
    if (!bound.ok) return bound;
    this.rememberLiveSession(
      context.runId,
      context.participantId,
      session,
      context,
      adapter,
      authority,
    );
    return receiptLike(receipt)
      ? { ...receipt, ...bound }
      : bound;
  }

  async #fixtureResume(adapter, sessionRecord, context, operation = 'resumeSession') {
    const authority = this.#fixtureAuthority(adapter);
    const expected = normalizeAuthority(context.expectedAdapterAuthority);
    const resume = adapterOwnOperation(adapter, operation);
    if (
      !authority
      || !resume
      || !authority.operations.includes(operation)
      || (expected && !authorityMatches(authority, expected))
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'fixture resume requires exact registered fixture authority',
      );
    }
    const session = {
      ...clone(sessionRecord),
      executionFence: context.executionFence || null,
    };
    try {
      const receipt = await resume.call(adapter, session, context);
      if (receiptLike(receipt) && receipt.ok === false) {
        if (['native_resume_unavailable', 'capability_unsupported'].includes(receipt.code)) {
          return success('rebuild', { session: null, evidence: receipt });
        }
        return receipt;
      }
      const resumed = receiptLike(receipt) ? receipt.session : receipt;
      if (!resumed || resumed.closed === true) {
        return failure(
          'recovery_required',
          'session_recovery_required',
          'fixture session could not be rehydrated',
        );
      }
      const bound = await this.#fixtureSessionBound(resumed, {
        adapter,
        participantId: context.participantId,
        role: context.role,
        cwd: context.cwd,
        executionFence: context.executionFence,
      });
      if (!bound.ok) return bound;
      this.rememberLiveSession(
        context.runId,
        context.participantId,
        resumed,
        context,
        adapter,
        authority,
      );
      return receiptLike(receipt)
        ? { ...receipt, ...bound }
        : { ...bound, status: 'native', session: resumed };
    } catch (error) {
      if (['native_resume_unavailable', 'capability_unsupported'].includes(error?.code)) {
        return success('rebuild', { session: null, evidence: {
          code: error.code,
          message: error.message,
        } });
      }
      return failure(error?.code || 'adapter_error', error?.code || 'adapter_error', error?.message || String(error));
    }
  }

  async resumeSession(adapter, sessionRecord, context = {}) {
    if (!this.#isFixture(adapter)) {
      return super.resumeSession(adapter, sessionRecord, context);
    }
    return this.#fixtureResume(adapter, sessionRecord, context);
  }

  async resumeSessionForCleanup(adapter, cleanupRef, context = {}) {
    if (!this.#isFixture(adapter)) {
      return super.resumeSessionForCleanup(adapter, cleanupRef, context);
    }
    const authority = this.#fixtureAuthority(adapter);
    if (!authority || !authority.operations.includes('resumeSession')) {
      return {
        kind: 'failure',
        ok: false,
        status: 'recovery_required',
        code: 'session_recovery_required',
        message: 'the cleanup session requires exact registered fixture authority',
        recoveryRequired: true,
        evidence: { adapterId: adapter?.adapterId || null },
      };
    }
    const resolved = this.resolveCleanupSessionIdentity(cleanupRef, {
      adapter,
      participants: context.durableParticipants || [],
      participantId: context.participantId || null,
      journalAdapterId: context.journalAdapterId || null,
      journalParticipantId: context.journalParticipantId || null,
    });
    if (!resolved.ok) return resolved;
    const resume = adapterOwnOperation(adapter, 'resumeSession');
    if (!resume) {
      return {
        kind: 'failure',
        ok: false,
        status: 'recovery_required',
        code: 'session_recovery_required',
        message: 'fixture adapter cannot resume provider state',
        recoveryRequired: true,
      };
    }
    const session = {
      ...clone(cleanupRef),
      adapterId: resolved.adapterId,
      participantId: resolved.participantId,
      executionFence: context.executionFence || cleanupRef.executionFence || null,
    };
    const resumeGeneration = typeof context.resumeGeneration === 'string'
      ? context.resumeGeneration
      : null;
    const generationKey = `${context.runId}\0${context.participantId}`;
    if (resumeGeneration) {
      this.cleanupResumeGenerations.set(generationKey, resumeGeneration);
    }
    const stillCurrent = () => (
      !resumeGeneration
      || this.cleanupResumeGenerations.get(generationKey) === resumeGeneration
    );
    try {
      const receipt = await resume.call(adapter, session, context);
      const resumed = receiptLike(receipt) ? receipt.session : receipt;
      if (!resumed || resumed.closed === true) {
        if (stillCurrent()) {
          this.cleanupResumeGenerations.delete(generationKey);
        }
        return {
          kind: 'failure',
          ok: false,
          status: 'recovery_required',
          code: 'session_recovery_required',
          message: 'fixture cleanup session could not be rehydrated',
          recoveryRequired: true,
          evidence: receipt || null,
        };
      }
      const mismatch = this.cleanupSessionIdentityMismatch(
        resolved.ref,
        resumed,
        { allowMissingAdapterId: true },
      );
      if (mismatch) {
        if (stillCurrent()) {
          this.cleanupResumeGenerations.delete(generationKey);
        }
        return {
          kind: 'failure',
          ok: false,
          status: 'recovery_required',
          code: 'session_recovery_required',
          message: `cleanup session does not match persisted ${mismatch.field}`,
          recoveryRequired: true,
          evidence: {
            mismatchedField: mismatch.field,
            expected: mismatch.expected,
            actual: mismatch.actual,
          },
        };
      }
      if (!stillCurrent()) {
        const close = adapterOwnOperation(adapter, 'closeSession');
        let closeReceipt = null;
        if (close) {
          closeReceipt = await close.call(adapter, resumed);
        }
        return {
          ...failure(
            'recovery_required',
            'session_recovery_required',
            'fixture cleanup resume completed after its attempt was fenced',
          ),
          lateResume: {
            session: clone(resumed),
            attemptId: context.attemptId || null,
            fence: context.fence || null,
            resumeGeneration,
            close: closeReceipt,
          },
        };
      }
      if (resumeGeneration) {
        this.cleanupResumeGenerations.delete(generationKey);
      }
      this.rememberLiveSession(
        context.runId,
        context.participantId,
        resumed,
        context.executionFence ? context : { ...context, executionFence: null },
        adapter,
        authority,
      );
      return success('resumed', {
        session: resumed,
        mode: 'cleanup-rehydrate',
      });
    } catch (error) {
      return {
        kind: 'failure',
        ok: false,
        status: 'recovery_required',
        code: 'session_recovery_required',
        message: error?.message || String(error),
        recoveryRequired: true,
        evidence: { code: error?.code || null },
      };
    }
  }

  async closeSession(adapter, session, options = {}) {
    if (!this.#isFixture(adapter)) {
      return super.closeSession(adapter, session, options);
    }
    const runId = options.runId || session?.runId || null;
    const participantId = options.participantId || session?.participantId || null;
    const key = `${runId}\0${participantId}`;
    const authority = this.#fixtureAuthority(adapter);
    const sessionAuthority = this.liveSessionAuthorities.get(session);
    const close = adapterOwnOperation(adapter, 'closeSession');
    if (
      !authority
      || !close
      || !authority.operations.includes('closeSession')
      || this.liveSessions.get(key) !== session
      || !sessionAuthority
      || sessionAuthority.adapter !== adapter
      || !authorityMatches(sessionAuthority.authority, authority)
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'fixture close requires the exact live session and adapter authority',
      );
    }
    try {
      const receipt = await withTimeout(
        close.call(adapter, session),
        options.timeoutMs,
        `session close for ${participantId || 'unknown participant'} timed out`,
      );
      if (receiptLike(receipt) && receipt.ok === false) return receipt;
      session.closed = true;
      this.releaseSessionBindings({ runId, participantId });
      return receiptLike(receipt)
        ? receipt
        : success('closed', { receipt: clone(receipt ?? null) });
    } catch (error) {
      return failure(error?.code || 'adapter_error', error?.code || 'adapter_error', error?.message || String(error));
    }
  }

  async startTurn(adapter, session, input, options = {}) {
    if (!this.#isFixture(adapter)) {
      return super.startTurn(adapter, session, input, options);
    }
    if (
      !input
      || typeof input.runId !== 'string'
      || typeof input.participantId !== 'string'
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'startTurn requires the managed run and participant identity',
      );
    }
    const key = `${input.runId}\0${input.participantId}`;
    const authority = this.#fixtureAuthority(adapter);
    const sessionAuthority = this.liveSessionAuthorities.get(session);
    const start = adapterOwnOperation(adapter, 'startTurn');
    if (
      !authority
      || !start
      || !authority.operations.includes('startTurn')
      || this.liveSessions.get(key) !== session
      || !sessionAuthority
      || sessionAuthority.adapter !== adapter
      || !authorityMatches(sessionAuthority.authority, authority)
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'fixture startTurn requires the exact live session and adapter authority',
      );
    }
    const sessionIdentity = this.sessionIdentityFor(session);
    const lockKey = `session\0${sessionIdentity}`;
    if (this.startTurnLocks.has(lockKey)) {
      return failure('paused', 'turn_in_progress', 'the managed session already has an active turn');
    }
    const lock = {
      runId: input.runId,
      participantId: input.participantId,
      turnId: input.turnId || null,
      startedAt: new Date(this.now()).toISOString(),
    };
    this.startTurnLocks.set(lockKey, lock);
    const fenceBinding = this.liveSessionFenceBindings.get(key);
    if (fenceBinding) {
      const checked = await validateCollabExecutionFenceHandle(
        fenceBinding.executionFence,
        {
          workspaceRoot: fenceBinding.workspaceRoot,
          writeScope: fenceBinding.writeScope,
          userId: fenceBinding.userId,
          grantVersion: fenceBinding.grantVersion,
          factoryVerified: this.factoryFenceIdentities.has(
            fenceBinding.executionFence,
          ),
          trustedIdentity: this.factoryFenceIdentities.get(
            fenceBinding.executionFence,
          ),
        },
      );
      if (!checked.ok) {
        this.startTurnLocks.delete(lockKey);
        return checked;
      }
    }
    const hadSessionFence = Object.hasOwn(session, 'executionFence');
    const previousSessionFence = session.executionFence;
    let attached = false;
    if (fenceBinding) {
      try {
        session.executionFence = fenceBinding.executionFence;
        attached = true;
      } catch {
        this.startTurnLocks.delete(lockKey);
        return failure('invalid_request', 'session_fence_mismatch', 'session cannot accept the live fence');
      }
    }
    let receipt;
    try {
      if (options.artifactInput) {
        input = {
          ...input,
          artifactInput: options.artifactInput,
          messages: [...(input.messages || []), {
            sender: 'relay',
            body: `Accepted upstream Git changes are available for read-only inspection under ${options.artifactInput.root}. Read ${options.artifactInput.manifestPath} for changed paths, Git modes, and deletions.`,
          }],
        };
      }
      if (typeof options.onEffectStart === 'function') options.onEffectStart();
      receipt = await start.call(adapter, session, input);
    } catch (error) {
      return {
        ...failure('effect_unknown', error?.code || 'adapter_error', error?.message || String(error)),
        callRef: error?.callRef || null,
        sideEffect: 'unknown',
      };
    } finally {
      if (this.startTurnLocks.get(lockKey) === lock) {
        this.startTurnLocks.delete(lockKey);
      }
      if (attached) {
        if (hadSessionFence) session.executionFence = previousSessionFence;
        else delete session.executionFence;
      }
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
    if (receipt.ok !== true) return failureResult(receipt);
    if (receipt.status === 'permission_required') {
      const requests = [];
      for (const rawRequest of receipt.permissionRequests || []) {
        const request = rawRequest?.officialRequestId ? rawRequest : rawRequest?.data;
        if (!request?.officialRequestId) continue;
        const event = receipt.turn?.events?.find(
          (candidate) => candidate.type === 'permission_request'
            && candidate.data?.officialRequestId === request.officialRequestId,
        ) || null;
        const providerAction = event?.data?.providerAction
          ?? request.providerAction;
        const providerActionDigest = event?.data?.providerActionDigest
          ?? request.providerActionDigest;
        this.pendingPermissions.set(
          `${input.runId}\0${request.officialRequestId}`,
          {
            runId: input.runId,
            nodeId: input.node?.nodeId || null,
            turnId: input.turnId,
            participantId: input.participantId,
            sessionKey: sessionIdentity,
            adapterId: adapter.adapterId,
            adapter,
            session,
            event,
            request,
            providerAction,
            providerActionDigest,
            requestedActionDigest: collabConstraintsDigest(request.action),
            expiresAt: request.expiresAt,
          },
        );
        requests.push(request);
      }
      return {
        kind: 'permission_required',
        ok: true,
        status: 'permission_required',
        permissionRequests: clone(requests),
        callRef: receipt.callRef || receipt.turn?.callRef || null,
        evidence: clone(receipt),
      };
    }
    const payload = receipt.result || receipt.body || receipt.turn?.result || null;
    const outcome = payload?.outcome || receipt.outcome || 'propose';
    return {
      kind: outcome === 'fail' ? 'failure' : 'outcome',
      ok: outcome !== 'fail',
      status: receipt.status || 'completed',
      outcome,
      body: clone(payload?.body ?? receipt.body ?? null),
      waitingOn: clone(payload?.waitingOn || receipt.waitingOn || []),
      callRef: receipt.callRef || receipt.turn?.callRef || null,
      evidence: clone(receipt),
      code: outcome === 'fail' ? (payload?.code || receipt.code || 'turn_failed') : null,
      message: outcome === 'fail' ? (payload?.message || receipt.message || null) : null,
    };
  }
}
