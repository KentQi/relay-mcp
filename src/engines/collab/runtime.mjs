import { realpath } from 'node:fs/promises';
import { collabConstraintsDigest } from './contract.mjs';

const clone = (value) => structuredClone(value);

const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

const receiptLike = (value) => (
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && own(value, 'ok')
  && typeof value.status === 'string'
);

const normalizedFailure = (receipt, operation, fallbackCode = 'adapter_error') => ({
  kind: 'failure',
  ok: false,
  status: receipt?.status || 'error',
  code: receipt?.code || fallbackCode,
  message: receipt?.message || `${operation} failed`,
  details: receipt?.details ?? null,
  callRef: receipt?.callRef || receipt?.turn?.callRef || null,
  turn: receipt?.turn ?? null,
  events: Array.isArray(receipt?.events) ? receipt.events : [],
  audit: receipt?.audit ?? null,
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

const parseStructuredResult = (value) => {
  if (value == null) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (own(value, 'outcome') || own(value, 'body') || own(value, 'waitingOn')) {
      return clone(value);
    }
    if (typeof value.text === 'string') {
      try {
        const parsed = JSON.parse(value.text);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed
          : { body: parsed };
      } catch {
        return { body: { text: value.text } };
      }
    }
    return { body: clone(value) };
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : { body: parsed };
    } catch {
      return { body: { text: value } };
    }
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

export class CollabRuntime {
  constructor({
    controlRoot = null,
    worktreeManager = null,
    startGrants = new Map(),
    now = () => Date.now(),
  } = {}) {
    this.controlRoot = controlRoot;
    this.worktreeManager = worktreeManager;
    this.startGrants = startGrants instanceof Map
      ? startGrants
      : new Map(Object.entries(startGrants || {}));
    this.now = now;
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

  async prepareWorkspace({ run, node, participant, turn }) {
    if (!this.worktreeManager) {
      return success('unmanaged', {
        workspace: null,
        executionFence: null,
      });
    }
    const startGrant = this.startGrantFor(run.runId);
    const common = {
      runId: run.runId,
      nodeId: node.nodeId,
      baseSha: run.baseSha,
      inputRefs: node.inputRefs || [],
      dependencies: node.dependsOn || [],
      environment: run.environment || {},
      adapterId: participant.adapterId,
      userId: startGrant?.userId || run.userId || null,
      grantVersion: node.grantVersion || run.grantVersion || 1,
    };
    const prepared = run.mode === 'worktree'
      ? await this.worktreeManager.createWriterWorktree({
          ...common,
          expectedBranch: run.branch || null,
          expectedHead: run.expectedHead || null,
          writeScope: node.writeScope || [],
          gitInputs: run.gitInputs || [],
        })
      : await this.worktreeManager.createResultWorkspace({
          ...common,
          gitInputs: run.gitInputs || [],
        });
    if (!prepared?.ok) return normalizedFailure(prepared, 'prepareWorkspace', 'workspace_unavailable');
    const workspace = run.mode === 'worktree'
      ? prepared.worktree
      : prepared.workspace;
    if (
      !workspace
      || typeof workspace.path !== 'string'
      || workspace.executionFence?.verified !== true
    ) {
      return failure(
        'runtime_state_corrupt',
        'runtime_state_corrupt',
        'P5 workspace did not return a path and verified execution fence',
      );
    }
    return success('ready', {
      workspace,
      executionFence: workspace.executionFence,
      reused: prepared.reused === true,
      turnId: turn.turnId,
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

  sessionContext({ run, node, participant, workspace, executionFence }) {
    const startGrant = this.startGrantFor(run.runId);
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
      userId: startGrant?.userId || run.userId || null,
      grantVersion: node.grantVersion || run.grantVersion || 1,
      sessionId: participant.sessionRef || null,
    };
  }

  async #validateSession(session, { adapter, participant, node, workspace, executionFence }) {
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
    if (
      executionFence
      && (
        session.executionFence?.verified !== true
        || session.executionFence.backend !== executionFence.backend
        || session.executionFence.workspaceRoot !== executionFence.workspaceRoot
        || collabConstraintsDigest(session.executionFence.writeScope)
          !== collabConstraintsDigest(executionFence.writeScope)
      )
    ) {
      return failure(
        'invalid_request',
        'session_fence_mismatch',
        'session execution fence does not match the P5 workspace',
      );
    }
    return success('bound', { session });
  }

  async openSession(adapter, context) {
    if (typeof adapter?.openSession !== 'function') {
      return failure('capability_unavailable', 'capability_unavailable', 'adapter does not implement openSession');
    }
    try {
      const receipt = await adapter.openSession(context);
      if (!receiptLike(receipt)) {
        return this.#validateSession(receipt, {
          adapter,
          participant: {
            participantId: context.participantId,
          },
          node: { role: context.role },
          workspace: context.cwd ? { path: context.cwd } : null,
          executionFence: context.executionFence,
        });
      }
      if (receipt.ok !== true) return normalizedFailure(receipt, 'openSession');
      if (!receipt.session || !['ready', 'opened'].includes(receipt.status)) {
        return normalizedFailure(receipt, 'openSession', 'invalid_session');
      }
      return this.#validateSession(receipt.session, {
        adapter,
        participant: { participantId: context.participantId },
        node: { role: context.role },
        workspace: context.cwd ? { path: context.cwd } : null,
        executionFence: context.executionFence,
      });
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
    const session = {
      ...clone(sessionRecord),
      executionFence: context.executionFence || sessionRecord.executionFence || null,
    };
    if (typeof adapter?.resumeSession !== 'function') {
      return success('native', { session, mode: 'resume-handle' });
    }
    try {
      const receipt = await adapter.resumeSession(session, {
        participantId: context.participantId,
        role: context.role,
        cwd: context.cwd,
        model: context.model,
        effort: context.effort,
        writeScope: context.writeScope,
        userId: context.userId,
        grantVersion: context.grantVersion,
      });
      if (!receiptLike(receipt)) {
        const bound = await this.#validateSession(receipt, {
          adapter,
          participant: { participantId: context.participantId },
          node: { role: context.role },
          workspace: { path: context.cwd },
          executionFence: context.executionFence,
        });
        return bound.ok
          ? success('native', { session: bound.session, mode: 'resume-handle' })
          : bound;
      }
      if (receipt.ok !== true) {
        if (['native_resume_unavailable', 'capability_unsupported'].includes(receipt.code)) {
          return success('rebuild', {
            session: null,
            reason: receipt.message,
            evidence: receipt,
          });
        }
        return normalizedFailure(receipt, 'resumeSession');
      }
      if (receipt.status === 'rebuild_required' || receipt.mode === 'rebuild') {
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
      return bound.ok
        ? success('native', { session: bound.session, mode: receipt.mode || 'native' })
        : bound;
    } catch (error) {
      if (['native_resume_unavailable', 'capability_unsupported'].includes(error?.code)) {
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

  async startTurn(adapter, session, input) {
    if (typeof adapter?.startTurn !== 'function') {
      return failure('capability_unavailable', 'capability_unavailable', 'adapter does not implement startTurn');
    }
    let receipt;
    try {
      receipt = await adapter.startTurn(session, input);
    } catch (error) {
      return {
        ...failure('effect_unknown', error?.code || 'adapter_error', error?.message || String(error)),
        callRef: error?.callRef || null,
        evidence: error?.evidence || null,
        sideEffect: error?.sideEffect || 'unknown',
      };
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
      return {
        kind: 'permission_required',
        ok: true,
        status: receipt.status,
        callRef: receipt.turn?.callRef || receipt.callRef || null,
        permissionRequests: sanitize(receipt.permissionRequests || []),
        evidence: sanitize(receipt),
      };
    }
    if (!['completed', 'waiting'].includes(receipt.status)) {
      return normalizedFailure(receipt, 'startTurn', 'invalid_adapter_receipt');
    }
    const payload = parseStructuredResult(receipt.result || receipt.turn?.result || null);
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
      code: outcome === 'fail' ? (payload.code || 'turn_failed') : null,
      message: outcome === 'fail' ? (payload.message || 'adapter reported failure') : null,
    };
  }

  normalizeCancel(receipt) {
    if (!receiptLike(receipt)) {
      return receipt?.status
        ? receipt
        : failure('effect_unknown', 'effect_unknown', 'adapter cancellation has no receipt');
    }
    const terminated = (
      receipt.ok === true
      && (
        ['cancel_requested', 'already_terminated', 'cancelled', 'terminated', 'isolated'].includes(receipt.status)
      )
      && receipt.termination?.exited === true
    );
    if (terminated) {
      return {
        status: 'terminated',
        evidence: sanitize(receipt),
        callRef: receipt.turn?.callRef || receipt.callRef || null,
        termination: clone(receipt.termination || null),
      };
    }
    if (receipt.ok === true && ['terminated', 'isolated'].includes(receipt.status)) {
      return clone(receipt);
    }
    return {
      status: 'unknown',
      message: receipt.message || 'adapter cancellation did not prove termination',
      evidence: sanitize(receipt),
      callRef: receipt.turn?.callRef || receipt.callRef || null,
    };
  }
}
