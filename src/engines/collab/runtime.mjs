import { realpath } from 'node:fs/promises';
import { collabConstraintsDigest } from './contract.mjs';
import { createApprovalStore } from './permissions.mjs';

const clone = (value) => structuredClone(value);

const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

const receiptLike = (value) => (
  value
  && typeof value === 'object'
  && !Array.isArray(value)
  && own(value, 'ok')
);

const normalizedFailure = (receipt, operation, fallbackCode = 'adapter_error') => ({
  kind: 'failure',
  ok: false,
  status: receipt?.status || 'error',
  code: receipt?.code || fallbackCode,
  message: receipt?.message || `${operation} failed`,
  details: sanitize(receipt?.details ?? null),
  callRef: receipt?.callRef || receipt?.turn?.callRef || null,
  turn: sanitize(receipt?.turn ?? null),
  events: Array.isArray(receipt?.events) ? sanitize(receipt.events) : [],
  audit: sanitize(receipt?.audit ?? null),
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
    approvalStoreFactory = createApprovalStore,
    now = () => Date.now(),
  } = {}) {
    this.controlRoot = controlRoot;
    this.worktreeManager = worktreeManager;
    this.startGrants = startGrants instanceof Map
      ? startGrants
      : new Map(Object.entries(startGrants || {}));
    this.approvalStoreFactory = approvalStoreFactory;
    this.approvalStores = new Map();
    this.pendingPermissions = new Map();
    this.liveSessions = new Map();
    this.liveTurns = new Map();
    this.trustedStates = new Map();
    this.now = now;
  }

  captureTrustedState(state) {
    if (!state?.run?.runId) {
      return failure('invalid_request', 'invalid_request', 'run state is required');
    }
    const runId = state.run.runId;
    if (state.startGrant) {
      this.startGrants.set(runId, sanitize(state.startGrant));
    } else {
      this.startGrants.delete(runId);
    }
    this.trustedStates.set(runId, {
      userId: state.userId || state.startGrant?.userId || null,
      startGrant: state.startGrant ? sanitize(state.startGrant) : null,
    });
    return success('captured', { runId });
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

  trustedStateFor(runId) {
    const state = this.trustedStates.get(runId);
    return state ? clone(state) : null;
  }

  approvalStoreKey(runId, adapterId) {
    return `${runId}\0${adapterId}`;
  }

  async ensureApprovalStore({ run, adapterId }) {
    if (!run?.runId || !adapterId) {
      return failure('invalid_request', 'invalid_request', 'run and adapterId are required');
    }
    const key = this.approvalStoreKey(run.runId, adapterId);
    const existing = this.approvalStores.get(key);
    if (existing) return success('ready', { store: existing.store });
    const trusted = this.trustedStateFor(run.runId);
    const startGrant = trusted?.startGrant || this.startGrantFor(run.runId);
    if (
      !startGrant
      || !trusted?.userId
      || startGrant.userId !== trusted.userId
      || startGrant.controlRoot !== run.controlRoot
    ) {
      return failure(
        'permission_binding_unavailable',
        'permission_binding_unavailable',
        'durable trusted startGrant/userId are required for permission handling',
      );
    }
    const created = await this.approvalStoreFactory({
      adapterId,
      startGrant: clone(startGrant),
      mode: run.mode,
      task: run.task ?? undefined,
      now: this.now,
    });
    if (!created?.ok || !created.store) {
      return normalizedFailure(created, 'createApprovalStore', 'permission_binding_unavailable');
    }
    this.approvalStores.set(key, {
      adapterId,
      runId: run.runId,
      store: created.store,
    });
    return success('ready', { store: created.store });
  }

  async prepareWorkspace({ run, node, participant, turn, acceptedArtifacts = [] }) {
    if (!Array.isArray(acceptedArtifacts) || (acceptedArtifacts.length > 0 && run.mode !== 'worktree')) {
      return failure('invalid_request', 'invalid_request', 'acceptedArtifacts requires worktree mode and a list');
    }
    if (!this.worktreeManager) {
      if (acceptedArtifacts.length > 0) {
        return failure('paused', 'workspace_unavailable', 'accepted artifacts require a managed writer workspace');
      }
      return success('unmanaged', {
        workspace: null,
        executionFence: null,
      });
    }
    if (run.mode === 'worktree') {
      const dependencies = turn.inputSnapshot?.dependencyVersions || [];
      const matchesDependency = (artifact, dependency) =>
        artifact?.nodeId === dependency.nodeId
        && artifact?.nodeRevision === dependency.nodeRevision
        && artifact?.resultId === dependency.resultId;
      if (
        acceptedArtifacts.some((artifact) => !dependencies.some((item) => matchesDependency(artifact, item)))
        || dependencies.some((item) => !acceptedArtifacts.some((artifact) => matchesDependency(artifact, item)))
      ) {
        return failure('paused', 'artifact_input_mismatch', 'accepted artifacts do not match the current turn dependencies');
      }
    }
    const startGrant = this.startGrantFor(run.runId);
    const common = {
      runId: run.runId,
      nodeId: node.nodeId,
      baseSha: run.baseSha,
      executionRoot: run.executionRoot || null,
      executionBranch: run.executionBranch || null,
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
          acceptedArtifacts,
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
    const materialized = workspace.materializedInputs;
    if (acceptedArtifacts.length > 0 && (!materialized?.root || !materialized.manifestPath)) {
      return failure('paused', 'workspace_unavailable', 'accepted artifact input manifest is unavailable');
    }
    return success('ready', {
      workspace,
      executionFence: workspace.executionFence,
      reused: prepared.reused === true,
      turnId: turn.turnId,
      ...(acceptedArtifacts.length > 0 ? {
        artifactInput: { root: materialized.root, manifestPath: materialized.manifestPath },
      } : {}),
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

  rememberLiveSession(runId, participantId, session) {
    if (runId && participantId && session) {
      this.liveSessions.set(`${runId}\0${participantId}`, session);
    }
    return session;
  }

  rememberLiveTurn(runId, participantId, turn) {
    if (runId && participantId && turn) {
      this.liveTurns.set(`${runId}\0${participantId}`, turn);
    }
    return turn;
  }

  sessionContext({ run, node, participant, workspace, executionFence }) {
    const startGrant = this.startGrantFor(run.runId);
    const approval = this.approvalStores.get(
      this.approvalStoreKey(run.runId, participant.adapterId),
    );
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
      permissionApprovals: approval
        ? (this.liveSessions.get(`${run.runId}\0${participant.participantId}`)?.permissionApprovals || [])
        : [],
      permissionApprovalConsumer: approval
        ? (decision) => approval.store.consumePermissionApproval(decision)
        : null,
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
        const bound = await this.#validateSession(receipt, {
          adapter,
          participant: {
            participantId: context.participantId,
          },
          node: { role: context.role },
          workspace: context.cwd ? { path: context.cwd } : null,
          executionFence: context.executionFence,
        });
        if (bound.ok) this.rememberLiveSession(context.runId, context.participantId, bound.session);
        return bound;
      }
      if (receipt.ok !== true) return normalizedFailure(receipt, 'openSession');
      if (!receipt.session || !['ready', 'opened'].includes(receipt.status)) {
        return normalizedFailure(receipt, 'openSession', 'invalid_session');
      }
      const bound = await this.#validateSession(receipt.session, {
        adapter,
        participant: { participantId: context.participantId },
        node: { role: context.role },
        workspace: context.cwd ? { path: context.cwd } : null,
        executionFence: context.executionFence,
      });
      if (bound.ok) this.rememberLiveSession(context.runId, context.participantId, bound.session);
      return bound;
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
        model: context.model ?? undefined,
        effort: context.effort ?? undefined,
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
        if (bound.ok) this.rememberLiveSession(context.runId, context.participantId, bound.session);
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
      if (bound.ok) this.rememberLiveSession(context.runId, context.participantId, bound.session);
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

  async startTurn(adapter, session, input, { artifactInput = null } = {}) {
    if (typeof adapter?.startTurn !== 'function') {
      return failure('capability_unavailable', 'capability_unavailable', 'adapter does not implement startTurn');
    }
    let receipt;
    try {
      const adapterInput = artifactInput ? {
        ...input,
        artifactInput,
        messages: [...(input.messages || []), {
          sender: 'relay',
          body: `Accepted upstream Git changes are available for read-only inspection under ${artifactInput.root}. Read ${artifactInput.manifestPath} for changed paths, Git modes, and deletions. File paths in the manifest are relative to their artifactId directory.`,
        }],
      } : input;
      receipt = await adapter.startTurn(session, adapterInput);
    } catch (error) {
      return {
        ...failure('effect_unknown', error?.code || 'adapter_error', error?.message || String(error)),
        callRef: error?.callRef || null,
        evidence: error?.evidence || null,
        sideEffect: error?.sideEffect || 'unknown',
      };
    }
    const adapterTurn = receiptLike(receipt)
      ? (receipt.turn || receipt.details?.turn || null)
      : null;
    if (adapterTurn) {
      this.rememberLiveTurn(
        input.runId,
        input.participantId,
        adapterTurn,
      );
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
      for (const request of receipt.permissionRequests || []) {
        if (!request?.officialRequestId) continue;
        const event = receipt.turn?.events?.find(
          (item) => item.type === 'permission_request' && item.data === request,
        ) || null;
        this.pendingPermissions.set(
          `${input.runId}\0${request.officialRequestId}`,
          {
            runId: input.runId,
            nodeId: input.node?.nodeId || null,
            turnId: input.turnId,
            adapterId: adapter.adapterId || null,
            adapter,
            session,
            officialTurn: receipt.turn || null,
            event,
            requestedActionDigest: collabConstraintsDigest(request.action),
            request: sanitize(request),
          },
        );
      }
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

  async createPermissionApprovals({
    run,
    node,
    turn,
    participant,
    session,
    executionFence,
    permissionRequests = [],
  }) {
    const storeReceipt = await this.ensureApprovalStore({
      run,
      adapterId: participant.adapterId,
    });
    if (!storeReceipt.ok) return storeReceipt;
    const grant = this.startGrantFor(run.runId);
    const now = this.now();
    const approvals = [];
    for (const request of permissionRequests) {
      const officialRequestId = request?.officialRequestId;
      const live = this.pendingPermissions.get(`${run.runId}\0${officialRequestId}`);
      if (
        !officialRequestId
        || !live?.event
        || !request.action
        || live.runId !== run.runId
        || live.nodeId !== node.nodeId
        || live.turnId !== turn.turnId
        || live.adapterId !== participant.adapterId
        || live.requestedActionDigest !== collabConstraintsDigest(request.action)
      ) {
        return failure(
          'permission_binding_unavailable',
          'permission_binding_unavailable',
          'official permission request must match the current run, node, turn, adapter, and action',
        );
      }
      const requestedExpiry = Number.isFinite(request.expiresAt)
        ? request.expiresAt
        : Math.min(now + 5 * 60_000, grant.expiresAt);
      const expiresAt = Math.min(requestedExpiry, grant.expiresAt);
      if (expiresAt <= now) {
        return failure('paused', 'approval_expired', 'official permission request has expired');
      }
      const requested = await storeReceipt.store.requestApproval({
        trustedChannel: true,
        actor: {
          kind: 'participant',
          id: node.participantId,
          participantId: node.participantId,
          authenticated: true,
        },
        officialRequestId,
        runId: run.runId,
        nodeId: node.nodeId,
        turnId: turn.turnId,
        grantVersion: node.grantVersion || 1,
        writeScope: executionFence?.writeScope || node.writeScope || [],
        action: request.action,
        expiresAt,
      });
      if (!requested?.ok || !requested.approval) {
        return normalizedFailure(
          requested,
          'requestApproval',
          'permission_binding_unavailable',
        );
      }
      const approval = {
        ...sanitize(requested.approval),
        nodeRevision: turn.nodeRevision,
      };
      live.approvalActionDigest = approval.actionDigest;
      session.permissionApprovals ||= [];
      if (
        !session.permissionApprovals.some(
          (item) => item.approvalId === approval.approvalId,
        )
      ) {
        session.permissionApprovals.push(clone(approval));
      }
      approvals.push(approval);
    }
    return success('pending', { approvals });
  }

  async authorizePendingApproval({
    run,
    pendingApproval,
    identity,
    decision,
    requestId,
  }) {
    const storeReceipt = await this.ensureApprovalStore({
      run,
      adapterId: pendingApproval.adapterId,
    });
    if (!storeReceipt.ok) return storeReceipt;
    const live = this.pendingPermissions.get(
      `${run.runId}\0${pendingApproval.officialRequestId}`,
    );
    if (!live?.event || !live.adapter) {
      return failure(
        'permission_transport_unavailable',
        'permission_transport_unavailable',
        'the official permission request is not live in this scheduler process',
      );
    }
    if (
      live.runId !== run.runId
      || live.nodeId !== pendingApproval.nodeId
      || live.turnId !== pendingApproval.turnId
      || live.adapterId !== pendingApproval.adapterId
      || live.approvalActionDigest !== pendingApproval.actionDigest
    ) {
      return failure(
        'permission_binding_unavailable',
        'permission_binding_unavailable',
        'live official request no longer matches the pending approval binding',
      );
    }
    const current = storeReceipt.store.getApproval(pendingApproval.approvalId);
    if (
      !current
      || current.runId !== pendingApproval.runId
      || current.nodeId !== pendingApproval.nodeId
      || current.turnId !== pendingApproval.turnId
      || current.participantId !== pendingApproval.participantId
      || current.userId !== identity?.id
      || current.grantVersion !== pendingApproval.grantVersion
      || current.actionDigest !== pendingApproval.actionDigest
      || current.expiresAt !== pendingApproval.expiresAt
    ) {
      return failure(
        'paused',
        'approval_mismatch',
        'approval no longer matches the official request, user, turn, action, grant, or TTL',
      );
    }
    const authorized = await storeReceipt.store.authorizeApproval({
      trustedChannel: true,
      actor: identity,
      approvalId: pendingApproval.approvalId,
      decision,
      requestId,
    });
    if (!authorized?.ok) {
      return normalizedFailure(authorized, 'authorizeApproval');
    }
    const responded = await live.adapter.respondPermission(live.event, {
      trustedChannel: true,
      actor: identity,
      decision,
      turnId: pendingApproval.turnId,
      approvalId: pendingApproval.approvalId,
      actionDigest: pendingApproval.actionDigest,
      grantVersion: pendingApproval.grantVersion,
      expiresAt: pendingApproval.expiresAt,
    });
    if (!responded?.ok) {
      return normalizedFailure(responded, 'respondPermission');
    }
    if (decision === 'deny') {
      return success('denied', {
        decision,
        evidence: sanitize(responded),
      });
    }
    const resultEvent = [...(responded.events || [])].reverse().find(
      (event) => event.type === 'result',
    );
    const payload = parseStructuredResult(resultEvent?.data || null);
    if (!payload) {
      return failure(
        'error',
        'missing_result',
        'allowed permission did not produce a current-turn result',
      );
    }
    return success('resumed', {
      decision,
      outcome: ['wait', 'propose', 'fail'].includes(payload.outcome)
        ? payload.outcome
        : 'propose',
      body: clone(payload.body ?? null),
      waitingOn: clone(payload.waitingOn || []),
      evidence: sanitize(responded),
    });
  }

  async probeTurn(adapter, turn, { runId, participantId } = {}) {
    if (typeof adapter?.probeTurn === 'function') {
      return this.normalizeProbe(await adapter.probeTurn(turn?.callRef || null));
    }
    const liveTurn = this.liveTurns.get(`${runId}\0${participantId}`)
      || this.liveSessions.get(`${runId}\0${participantId}`)?.activeTurn
      || null;
    if (liveTurn?.status === 'cancelled') {
      return {
        status: 'terminated',
        callRef: liveTurn.callRef || turn?.callRef || null,
        evidence: sanitize(liveTurn),
      };
    }
    if (liveTurn?.processEvidence?.exited === true) {
      return {
        status: 'terminated',
        callRef: liveTurn.callRef || turn?.callRef || null,
        evidence: sanitize(liveTurn),
      };
    }
    return {
      status: 'unknown',
      callRef: liveTurn?.callRef || turn?.callRef || null,
      evidence: liveTurn ? sanitize(liveTurn) : null,
    };
  }

  normalizeProbe(receipt) {
    if (!receiptLike(receipt)) {
      return receipt?.status ? receipt : { status: 'unknown' };
    }
    if (receipt.ok === true && ['terminated', 'isolated'].includes(receipt.status)) {
      return clone(receipt);
    }
    if (
      receipt.ok === true
      && ['cancel_requested', 'cancelled', 'already_terminated'].includes(receipt.status)
      && receipt.termination?.exited === true
    ) {
      return {
        status: 'terminated',
        callRef: receipt.turn?.callRef || receipt.callRef || null,
        evidence: sanitize(receipt),
        termination: clone(receipt.termination),
      };
    }
    return {
      status: 'unknown',
      message: receipt.message || 'adapter turn state is unknown',
      evidence: sanitize(receipt),
    };
  }

  async cancelTurn(adapter, persistedTurn, {
    runId,
    participantId,
  } = {}) {
    if (typeof adapter?.cancelTurn !== 'function') {
      return {
        status: 'unknown',
        message: 'adapter does not implement cancelTurn',
      };
    }
    const liveTurn = this.liveSessions.get(`${runId}\0${participantId}`)?.activeTurn
      || this.liveTurns.get(`${runId}\0${participantId}`)
      || persistedTurn;
    try {
      const receipt = await adapter.cancelTurn(liveTurn);
      const evidenceTurn = receipt?.turn || receipt?.details?.turn || null;
      if (evidenceTurn) {
        this.rememberLiveTurn(runId, participantId, evidenceTurn);
      }
      return this.normalizeCancel(receipt);
    } catch (error) {
      return {
        status: ['terminated', 'isolated'].includes(error?.status)
          ? error.status
          : 'unknown',
        message: error?.message || String(error),
        evidence: error?.evidence || null,
        callRef: error?.callRef || liveTurn?.callRef || null,
      };
    }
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
