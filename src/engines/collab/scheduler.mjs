import { randomUUID } from 'node:crypto';
import {
  COLLAB_ERROR_CODES,
  COLLAB_STATUSES,
  makeCollabReceipt,
  validateCollabRequest,
} from './contract.mjs';
import { assertRootBindingCurrent } from './store.mjs';

const clone = (value) => structuredClone(value);

const structuralJson = (value) => JSON.stringify(value ?? null);

const rejected = (action, code, message, requestId = null) =>
  makeCollabReceipt({
    action,
    status: COLLAB_STATUSES.REJECTED,
    code,
    message,
    requestId,
  });

const completed = (action, requestId, details) =>
  makeCollabReceipt({
    action,
    status: COLLAB_STATUSES.COMPLETED,
    requestId,
    details,
  });

const ensureSchedulerState = (run) => {
  const scheduler = run.scheduler && typeof run.scheduler === 'object'
    ? run.scheduler
    : {};
  scheduler.sessionHandles = scheduler.sessionHandles || {};
  scheduler.executionSlots = scheduler.executionSlots || {};
  scheduler.dispatchIntents = scheduler.dispatchIntents || [];
  scheduler.turnCounter = Number.isSafeInteger(scheduler.turnCounter)
    ? scheduler.turnCounter
    : 0;
  scheduler.blocked = scheduler.blocked || null;
  run.scheduler = scheduler;
  return scheduler;
};

const participantOf = (run, participantId) =>
  (run.participants || []).find((item) => item.participantId === participantId)
  || run.constraints?.participants?.find((item) => item.participantId === participantId)
  || null;

const nodeOf = (run, nodeId) =>
  (run.nodes || []).find((item) => item.nodeId === nodeId) || null;

const sessionKeyOf = (participant) =>
  participant.sessionRef || participant.participantId;

const identityFor = (run, id) => {
  if (id === run.initiatorId) {
    return {
      kind: 'initiator',
      id,
      authenticated: true,
    };
  }
  const participant = participantOf(run, id);
  if (!participant) return null;
  return {
    kind: 'participant',
    id: participant.participantId,
    participantId: participant.participantId,
    adapterId: participant.adapterId,
    authenticated: true,
  };
};

const participantIdentityFor = (run, id) => {
  const participant = participantOf(run, id);
  if (!participant) return null;
  return {
    kind: 'participant',
    id: participant.participantId,
    participantId: participant.participantId,
    adapterId: participant.adapterId,
    authenticated: true,
  };
};

const blockedResult = (blocked) => ({
  status: 'blocked',
  blocked: clone(blocked),
  waitingOn: clone(blocked.waitingOn || []),
});

const contextFor = (state, identity) => ({
  trustedChannel: true,
  identity,
  capabilities: state.capabilities || state.run.capabilities || {},
  startGrant: state.startGrant || null,
  run: state.run,
  now: Date.now(),
});

const requestDigest = (request) =>
  structuralJson(request);

const messageForParticipant = (run, participantId) =>
  (run.messages || []).filter((message) => (
    message.recipient === participantId
    && !message.processedByTurn
  ));

const acceptedResultFor = (run, nodeId, nodeRevision = null) =>
  (run.results || []).find((result) => (
    result.nodeId === nodeId
    && result.status === 'accepted'
    && (nodeRevision == null || result.nodeRevision === nodeRevision)
  )) || null;

const appendInbox = (state, item) => {
  state.sequence = (state.sequence || 0) + 1;
  const message = {
    messageId: `msg-${randomUUID()}`,
    seq: state.sequence,
    createdAt: new Date().toISOString(),
    processedByTurn: null,
    ...item,
  };
  state.run.messages.push(message);
  return message;
};

const releaseTurnSlot = (run, turn) => {
  const scheduler = ensureSchedulerState(run);
  if (turn?.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
};

const setBlocked = (run, code, message, {
  waitingOn = [],
  continueCondition = '',
  now = Date.now(),
} = {}) => {
  const scheduler = ensureSchedulerState(run);
  if (!scheduler.blocked || scheduler.blocked.code !== code) {
    scheduler.blocked = {
      code,
      message,
      waitingOn: [...waitingOn].sort(),
      continueCondition,
      since: new Date(now).toISOString(),
    };
  }
  run.status = 'blocked';
  run.blocked = clone(scheduler.blocked);
  return run.blocked;
};

const clearBlocked = (run) => {
  const scheduler = ensureSchedulerState(run);
  scheduler.blocked = null;
  run.blocked = null;
  if (run.status === 'blocked') run.status = 'active';
};

const allNodesComplete = (run) =>
  (run.nodes || []).length > 0
  && run.nodes.every((node) => node.status === 'completed');

const waitingNodes = (run) =>
  (run.nodes || []).filter((node) => node.status === 'waiting');

const isDependencySatisfied = (run, node, dependencyId) => {
  const dependency = nodeOf(run, dependencyId);
  return dependency?.status === 'completed'
    && !!acceptedResultFor(run, dependencyId, dependency.nodeRevision);
};

const isNodeReady = (run, node) => {
  if (!['pending', 'waiting'].includes(node.status)) return false;
  if (node.status === 'waiting' && messageForParticipant(run, node.participantId).length === 0) {
    return false;
  }
  const references = new Set([...(node.dependsOn || []), ...(node.inputRefs || [])]);
  for (const dependencyId of references) {
    if (!isDependencySatisfied(run, node, dependencyId)) return false;
  }
  return (node.grantVersion || 1) <= (run.grantVersion || 1);
};

const inputSnapshotFor = (run, node, messages) => {
  const dependencies = [...new Set([...(node.dependsOn || []), ...(node.inputRefs || [])])];
  return {
    planRevision: run.planRevision,
    nodeRevision: node.nodeRevision,
    grantVersion: node.grantVersion,
    dependencyVersions: dependencies.map((dependencyId) => {
      const dependency = nodeOf(run, dependencyId);
      const result = acceptedResultFor(run, dependencyId, dependency?.nodeRevision);
      return {
        nodeId: dependencyId,
        nodeRevision: dependency?.nodeRevision || 0,
        resultId: result?.resultId || null,
      };
    }),
    messageIds: messages.map((message) => message.messageId),
  };
};

const authorizedInputsFor = (run, node, messages) => {
  const dependencies = [...new Set([...(node.dependsOn || []), ...(node.inputRefs || [])])];
  return {
    results: dependencies.map((dependencyId) => {
      const dependency = nodeOf(run, dependencyId);
      const result = acceptedResultFor(run, dependencyId, dependency?.nodeRevision);
      return {
        nodeId: dependencyId,
        nodeRevision: dependency?.nodeRevision || 0,
        resultId: result?.resultId || null,
        body: result?.body ?? null,
      };
    }),
    messages: messages.map((message) => ({
      messageId: message.messageId,
      sender: message.sender,
      body: message.body,
    })),
  };
};

const nodeComparable = (node) => ({
  participantId: node.participantId,
  nodeRevision: node.nodeRevision,
  grantVersion: node.grantVersion,
  role: node.role || null,
  dependsOn: [...(node.dependsOn || [])].sort(),
  inputRefs: [...(node.inputRefs || [])].sort(),
  writeScope: [...(node.writeScope || [])].sort(),
  model: node.model || null,
  effort: node.effort || null,
});

const descendantsOf = (nodes, roots) => {
  const downstream = new Map(nodes.map((node) => [node.nodeId, []]));
  for (const node of nodes) {
    for (const dependency of node.dependsOn || []) {
      downstream.get(dependency)?.push(node.nodeId);
    }
  }
  const affected = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (affected.has(nodeId)) continue;
    affected.add(nodeId);
    queue.push(...(downstream.get(nodeId) || []));
  }
  return affected;
};

export class CollabScheduler {
  constructor({
    store,
    adapters = {},
    limits = {},
    now = () => Date.now(),
    authorizeDispatch = null,
  } = {}) {
    if (!store) throw new TypeError('CollabScheduler requires a durable CollabStore transaction interface');
    this.store = store;
    this.adapters = adapters instanceof Map ? Object.fromEntries(adapters) : adapters;
    this.limits = {
      maxConcurrent: 4,
      maxTurns: 200,
      noProgressMs: 60_000,
      ...limits,
    };
    this.now = now;
    this.authorizeDispatch = authorizeDispatch;
  }

  async status(runId) {
    const recovered = await this.store.recover(runId);
    return {
      run: clone(recovered.state.run),
      boundary: clone(recovered.boundary),
      eventSeq: recovered.boundary.seq,
    };
  }

  async plan(request) {
    const action = request.action || 'plan';
    let recovered = await this.store.recover(request.runId);
    const identity = identityFor(recovered.state.run, recovered.state.run.initiatorId);
    const validated = validateCollabRequest(request, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    const idempotencyKey = validated.details.idempotencyKey;
    return this.store.transact(
      request.runId,
      { idempotencyKey, requestDigest: requestDigest(normalized) },
      (state) => {
        const run = state.run;
        const scheduler = ensureSchedulerState(run);
        const oldNodes = [...(run.nodes || [])];
        const newNodes = normalized.nodes;
        const oldById = new Map(oldNodes.map((node) => [node.nodeId, node]));
        const newById = new Map(newNodes.map((node) => [node.nodeId, node]));
        const changed = new Set();
        for (const newNode of newNodes) {
          const oldNode = oldById.get(newNode.nodeId);
          if (!oldNode || structuralJson(nodeComparable(oldNode)) !== structuralJson(nodeComparable(newNode))) {
            changed.add(newNode.nodeId);
          }
        }
        for (const oldNode of oldNodes) {
          if (!newById.has(oldNode.nodeId)) changed.add(oldNode.nodeId);
        }
        const affected = descendantsOf([...oldNodes, ...newNodes], changed);
        if (changed.size > 0) {
          for (const result of run.results || []) {
            if (affected.has(result.nodeId)) {
              result.status = 'invalidated';
              result.invalidatedAt = new Date(this.now()).toISOString();
              result.invalidatedReason = 'node revision or dependency changed';
            }
          }
          for (const candidate of run.candidates || []) {
            if (affected.has(candidate.nodeId)) {
              candidate.status = 'invalidated';
              candidate.invalidatedAt = new Date(this.now()).toISOString();
            }
          }
          const invalidCurrent = (run.candidates || []).find((candidate) => (
            candidate.candidateId === run.currentCandidateId
            && candidate.status === 'invalidated'
          ));
          if (invalidCurrent) run.currentCandidateId = null;
          for (const turn of run.turns || []) {
            if (turn.status === 'active' && affected.has(turn.nodeId)) {
              turn.status = 'stale';
              if (turn.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
            }
          }
        }

        run.participants = normalized.participants;
        run.nodes = newNodes.map((newNode) => {
          const oldNode = oldById.get(newNode.nodeId);
          const invalidated = affected.has(newNode.nodeId);
          return {
            ...newNode,
            status: invalidated || !oldNode ? 'pending' : (oldNode.status || 'pending'),
            attempt: invalidated || !oldNode ? 0 : (oldNode.attempt || 0),
            wait: invalidated || !oldNode ? null : (oldNode.wait || null),
            lastSeenSeq: invalidated || !oldNode ? 0 : (oldNode.lastSeenSeq || 0),
            wakePending: false,
          };
        });
        run.planRevision = normalized.expectedPlanRevision + 1;
        run.status = 'active';
        clearBlocked(run);
        return {
          state,
          events: [{
            type: 'plan_committed',
            planRevision: run.planRevision,
            changed: [...changed].sort(),
            affected: [...affected].sort(),
          }],
          receipt: completed('plan', normalized.requestId, {
            planRevision: run.planRevision,
            changedNodes: [...changed].sort(),
            invalidatedNodes: [...affected].sort(),
          }),
        };
      },
    );
  }

  async send(request, { from = null } = {}) {
    let recovered = await this.store.recover(request.runId);
    const senderId = from || recovered.state.run.initiatorId;
    const identity = identityFor(recovered.state.run, senderId);
    if (!identity) {
      return rejected(
        'send',
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        `unknown send identity: ${senderId}`,
        request.requestId || null,
      );
    }
    const validated = validateCollabRequest(request, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    return this.store.transact(
      request.runId,
      {
        idempotencyKey: validated.details.idempotencyKey,
        requestDigest: requestDigest(normalized),
      },
      (state) => {
        const run = state.run;
        const scheduler = ensureSchedulerState(run);
        const waiting = waitingNodes(run).filter((node) => node.participantId === normalized.to);
        for (const node of waiting) {
          node.wakePending = true;
          node.status = 'pending';
          node.wait = null;
        }
        if (waiting.length) {
          clearBlocked(run);
          run.status = 'active';
        }
        const message = appendInbox(state, {
          kind: 'message',
          sender: identity.kind === 'participant' ? identity.participantId : identity.id,
          recipient: normalized.to,
          body: normalized.body,
          inReplyTo: normalized.inReplyTo || null,
        });
        scheduler.lastRelevantWakeSeq = message.seq;
        return {
          state,
          events: [{
            type: 'message_enqueued',
            messageId: message.messageId,
            recipient: message.recipient,
            seq: message.seq,
          }],
          receipt: completed('send', normalized.requestId, {
            messageId: message.messageId,
            seq: message.seq,
          }),
        };
      },
    );
  }

  async inbox(request, { from = null } = {}) {
    const recovered = await this.store.recover(request.runId);
    const identity = identityFor(
      recovered.state.run,
      from || recovered.state.run.initiatorId,
    );
    if (!identity) {
      return rejected(
        'inbox',
        COLLAB_ERROR_CODES.UNAUTHORIZED,
        `unknown inbox identity: ${from}`,
        null,
      );
    }
    const validated = validateCollabRequest(request, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    const parsedCursor = Number.parseInt(String(normalized.cursor ?? '0'), 10);
    const cursor = Number.isSafeInteger(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0;
    const limit = Number.isSafeInteger(normalized.limit) ? normalized.limit : 20;
    const available = (recovered.state.run.messages || [])
      .filter((message) => message.recipient === normalized.recipient && message.seq > cursor)
      .sort((left, right) => left.seq - right.seq);
    const items = available.slice(0, limit).map((message) => clone(message));
    return completed('inbox', null, {
      items,
      nextCursor: String(items.length ? items.at(-1).seq : cursor),
      hasMore: available.length > items.length,
    });
  }

  async report(request, { adapterResult = null } = {}) {
    let recovered = await this.store.recover(request.runId);
    const turn = (recovered.state.run.turns || []).find((item) => item.turnId === request.turnId);
    if (!turn) {
      return rejected(
        'report',
        COLLAB_ERROR_CODES.STALE_TURN,
        `report does not match the active turn for node ${request.nodeId}`,
        request.requestId || null,
      );
    }
    const identity = participantIdentityFor(recovered.state.run, turn.participantId);
    const validated = validateCollabRequest(request, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const normalized = validated.details.request;
    return this.store.transact(
      request.runId,
      {
        idempotencyKey: validated.details.idempotencyKey,
        requestDigest: requestDigest(normalized),
      },
      (state) => {
        const run = state.run;
        const scheduler = ensureSchedulerState(run);
        const activeTurn = run.turns.find((item) => item.turnId === normalized.turnId);
        if (!activeTurn || activeTurn.status !== 'active') {
          return {
            state,
            events: [],
            receipt: rejected(
              'report',
              COLLAB_ERROR_CODES.STALE_TURN,
              'turn is no longer active',
              normalized.requestId,
            ),
            result: rejected(
              'report',
              COLLAB_ERROR_CODES.STALE_TURN,
              'turn is no longer active',
              normalized.requestId,
            ),
          };
        }
        const executedMessageIds = new Set(activeTurn.inputSnapshot?.messageIds || []);
        for (const message of run.messages || []) {
          if (executedMessageIds.has(message.messageId) && !message.processedByTurn) {
            message.processedByTurn = activeTurn.turnId;
            message.processedAt = new Date(this.now()).toISOString();
          }
        }
        const node = nodeOf(run, normalized.nodeId);
        const participant = participantOf(run, node.participantId);
        releaseTurnSlot(run, activeTurn);
        activeTurn.finishedAt = new Date(this.now()).toISOString();
        let receipt;
        if (normalized.outcome === 'wait') {
          activeTurn.status = 'waiting';
          activeTurn.waitingOn = [...(adapterResult?.waitingOn || [])];
          node.status = 'waiting';
          node.wait = {
            turnId: activeTurn.turnId,
            attempt: activeTurn.attempt,
            waitingOn: activeTurn.waitingOn,
            since: new Date(this.now()).toISOString(),
          };
          const queued = messageForParticipant(run, participant.participantId);
          if (queued.length > 0) {
            node.status = 'pending';
            node.wakePending = true;
          }
          if (!scheduler.noProgressSince) {
            scheduler.noProgressSince = new Date(this.now()).toISOString();
          }
          clearBlocked(run);
          run.status = 'active';
          receipt = completed('report', normalized.requestId, {
            accepted: true,
            outcome: 'wait',
            woke: queued.length > 0,
            turnId: activeTurn.turnId,
          });
        } else if (normalized.outcome === 'propose') {
          activeTurn.status = 'completed';
          node.status = 'completed';
          node.wait = null;
          node.wakePending = false;
          scheduler.noProgressSince = null;
          const result = {
            resultId: `result-${randomUUID()}`,
            runId: run.runId,
            nodeId: node.nodeId,
            nodeRevision: node.nodeRevision,
            participantId: participant.participantId,
            attempt: activeTurn.attempt,
            turnId: activeTurn.turnId,
            inputSnapshot: clone(activeTurn.inputSnapshot),
            body: clone(adapterResult?.body ?? null),
            status: 'accepted',
            acceptedAt: new Date(this.now()).toISOString(),
          };
          run.results.push(result);
          const delivery = appendInbox(state, {
            kind: 'turn_result',
            sender: participant.participantId,
            recipient: run.initiatorId,
            result: clone(result),
            body: '',
          });
          result.resultMessageId = delivery.messageId;
          receipt = completed('report', normalized.requestId, {
            accepted: true,
            outcome: 'propose',
            resultId: result.resultId,
            turnId: activeTurn.turnId,
          });
        } else {
          activeTurn.status = 'failed';
          node.status = 'failed';
          node.wait = null;
          setBlocked(run, 'node_failed', `node ${node.nodeId} reported failure`, {
            continueCondition: 'revise the plan, resume the node, or cancel the run',
            now: this.now(),
          });
          receipt = completed('report', normalized.requestId, {
            accepted: true,
            outcome: 'fail',
            turnId: activeTurn.turnId,
          });
        }
        return {
          state,
          events: [{
            type: 'turn_outcome_accepted',
            turnId: activeTurn.turnId,
            outcome: normalized.outcome,
          }],
          receipt,
        };
      },
    );
  }

  async run(runId) {
    const maxTurns = Math.max(1, this.limits.maxTurns);
    const maxConcurrent = Math.max(1, this.limits.maxConcurrent);
    for (let iteration = 0; iteration < maxTurns + 2; iteration += 1) {
      const recovered = await this.store.recover(runId);
      const run = recovered.state.run;
      const scheduler = ensureSchedulerState(run);
      if (run.status === 'cancelled') return clone(run);
      if (recovered.state.cancelling === true || run.status === 'cancelling') return clone(run);
      if (scheduler.blocked?.code === 'effect_unknown') {
        run.status = 'blocked';
        run.blocked = clone(scheduler.blocked);
        return clone(run);
      }
      if (scheduler.blocked?.code === 'stale_claim_generation') {
        run.status = 'blocked';
        run.blocked = clone(scheduler.blocked);
        return clone(run);
      }
      if (allNodesComplete(run)) {
        if (run.status !== 'completed' || run.blocked) {
          const updated = await this.store.transact(runId, {}, (state) => {
            state.run.status = 'completed';
            state.run.blocked = null;
            ensureSchedulerState(state.run).blocked = null;
            return {
              state,
              events: [{ type: 'run_completed' }],
            };
          });
          return clone(updated.run);
        }
        return clone(run);
      }

      const activeSlots = Object.values(scheduler.executionSlots).filter(Boolean).length;
      const available = Math.max(0, maxConcurrent - activeSlots);
      const usedSessions = new Set(Object.entries(scheduler.executionSlots)
        .filter(([, turnId]) => !!turnId)
        .map(([sessionKey]) => sessionKey));
      const ready = [];
      for (const node of run.nodes || []) {
        if (!isNodeReady(run, node)) continue;
        const participant = participantOf(run, node.participantId);
        if (!participant) continue;
        const sessionKey = sessionKeyOf(participant);
        if (usedSessions.has(sessionKey)) continue;
        usedSessions.add(sessionKey);
        ready.push(node);
        if (ready.length >= available) break;
      }

      if (ready.length === 0) {
        const waiting = waitingNodes(run);
        const outstanding = (run.nodes || []).filter((node) => (
          !['completed', 'failed', 'cancelled', 'invalidated'].includes(node.status)
        ));
        if (scheduler.turnCounter >= maxTurns && outstanding.length) {
          const blocked = setBlocked(
            run,
            'turn_budget_exhausted',
            `turn budget ${maxTurns} is exhausted while work remains`,
            {
              continueCondition: 'resume with a larger turn budget after reviewing progress',
              now: this.now(),
            },
          );
          await this.store.transact(runId, {}, (state) => {
            state.run.status = 'blocked';
            state.run.blocked = clone(blocked);
            ensureSchedulerState(state.run).blocked = clone(blocked);
            return {
              state,
              events: [{ type: 'run_blocked', code: blocked.code }],
            };
          });
          return blockedResult(blocked);
        }
        if (waiting.length) {
          const waitingOn = waiting.map((node) => node.participantId);
          const mutual = waiting.length > 1 && waiting.every((node) => (
            (node.wait?.waitingOn || []).some((target) => waitingOn.includes(target))
          ));
          const sinceMs = scheduler.noProgressSince ? Date.parse(scheduler.noProgressSince) : this.now();
          const elapsed = this.now() - sinceMs;
          if (elapsed >= this.limits.noProgressMs) {
            const code = mutual ? 'mutual_wait' : 'no_progress';
            const blocked = setBlocked(
              run,
              code,
              mutual
                ? `participants are waiting on each other: ${waitingOn.sort().join(', ')}`
                : `no participant made progress for ${elapsed}ms`,
              {
                waitingOn,
                continueCondition: 'send a relevant message, revise the plan, resume, cancel, or raise the no-progress budget',
                now: this.now(),
              },
            );
            await this.store.transact(runId, {}, (state) => {
              state.run.status = 'blocked';
              state.run.blocked = clone(blocked);
              ensureSchedulerState(state.run).blocked = clone(blocked);
              return {
                state,
                events: [{ type: 'run_blocked', code: blocked.code }],
              };
            });
            return blockedResult(blocked);
          }
          const waitingState = await this.store.transact(runId, {}, (state) => {
            state.run.status = 'waiting';
            state.run.blocked = null;
            ensureSchedulerState(state.run).blocked = null;
            return {
              state,
              events: [{ type: 'run_waiting', waitingOn }],
            };
          });
          return clone(waitingState.run);
        }
        const code = scheduler.turnCounter >= maxTurns
          ? 'turn_budget_exhausted'
          : 'no_runnable_nodes';
        const blocked = setBlocked(
          run,
          code,
          code === 'turn_budget_exhausted'
            ? `turn budget ${maxTurns} is exhausted`
            : 'no node is runnable with the current dependencies and grants',
          {
            continueCondition: 'revise the plan, resume a paused node, or cancel the run',
            now: this.now(),
          },
        );
        await this.store.transact(runId, {}, (state) => {
          state.run.status = 'blocked';
          state.run.blocked = clone(blocked);
          ensureSchedulerState(state.run).blocked = clone(blocked);
          return {
            state,
            events: [{ type: 'run_blocked', code: blocked.code }],
          };
        });
        return blockedResult(blocked);
      }

      await Promise.all(ready.map((node) => this.#dispatchNode(runId, node.nodeId)));
    }
    const recovered = await this.store.recover(runId);
    const blocked = setBlocked(
      recovered.state.run,
      'turn_budget_exhausted',
      `turn budget ${maxTurns} is exhausted`,
      {
        continueCondition: 'resume with reviewed authorization and a larger turn budget',
        now: this.now(),
      },
    );
    await this.store.transact(runId, {}, (state) => {
      state.run.status = 'blocked';
      state.run.blocked = clone(blocked);
      ensureSchedulerState(state.run).blocked = clone(blocked);
      return {
        state,
        events: [{ type: 'run_blocked', code: blocked.code }],
      };
    });
    return blockedResult(blocked);
  }

  async resume(runId, { nodeId = null, requestId = null } = {}) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    const identity = identityFor(run, run.initiatorId);
    const validated = validateCollabRequest(
      {
        root: run.controlRoot,
        action: 'resume',
        runId,
        ...(nodeId ? { nodeId } : {}),
        requestId: requestId || `resume-${randomUUID()}`,
      },
      contextFor(recovered.state, identity),
    );
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const unknownTurns = run.turns.filter((turn) => (
      turn.status === 'effect_unknown'
      && (!nodeId || turn.nodeId === nodeId)
    ));
    if (!unknownTurns.length) {
      await this.store.transact(runId, {}, (state) => {
        const scheduler = ensureSchedulerState(state.run);
        for (const node of state.run.nodes || []) {
          if ((!nodeId || node.nodeId === nodeId) && node.status === 'blocked') {
            node.status = 'pending';
          }
        }
        state.cancelling = false;
        scheduler.blocked = null;
        state.run.blocked = null;
        state.run.status = 'active';
        return {
          state,
          events: [{ type: 'run_resumed', nodeId }],
        };
      });
      return this.run(runId);
    }
    const evidence = [];
    for (const turn of unknownTurns) {
      const node = nodeOf(run, turn.nodeId);
      const participant = participantOf(run, node.participantId);
      const adapter = this.#adapter(participant);
      const probe = typeof adapter?.probeTurn === 'function'
        ? await adapter.probeTurn(turn.callRef || null)
        : { status: 'unknown' };
      evidence.push({ turnId: turn.turnId, probe });
      if (!['terminated', 'isolated'].includes(probe?.status)) {
        return clone(run);
      }
    }
    await this.store.transact(runId, {}, (state) => {
      const scheduler = ensureSchedulerState(state.run);
      state.cancelling = false;
      for (const turnEvidence of evidence) {
        const turn = state.run.turns.find((item) => item.turnId === turnEvidence.turnId);
        const node = nodeOf(state.run, turn.nodeId);
        turn.status = turnEvidence.probe.status === 'terminated' ? 'cancelled' : 'isolated';
        turn.terminationEvidence = clone(turnEvidence.probe);
        node.status = 'pending';
        node.wait = null;
        node.wakePending = false;
        if (turn.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
      }
      scheduler.blocked = null;
      state.run.blocked = null;
      state.run.status = 'active';
      return {
        state,
        events: [{ type: 'effect_unknown_resolved', evidence: clone(evidence) }],
      };
    });
    return this.run(runId);
  }

  async cancel(runId, { nodeId = null, requestId = null } = {}) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    const identity = identityFor(run, run.initiatorId);
    const normalizedRequest = {
      root: run.controlRoot,
      action: 'cancel',
      runId,
      ...(nodeId ? { nodeId } : {}),
      requestId: requestId || `cancel-${randomUUID()}`,
    };
    const validated = validateCollabRequest(normalizedRequest, contextFor(recovered.state, identity));
    if (validated.status !== COLLAB_STATUSES.VALIDATED) return validated;
    const turnsToCancel = run.turns.filter((turn) => (
      ['active', 'waiting', 'effect_unknown'].includes(turn.status)
      && (!nodeId || turn.nodeId === nodeId)
    ));
    await this.store.transact(runId, {}, (state) => {
      state.cancelling = true;
      state.run.status = 'cancelling';
      const scheduler = ensureSchedulerState(state.run);
      if (nodeId) {
        const node = nodeOf(state.run, nodeId);
        if (node) node.status = 'cancelling';
      }
      scheduler.executionSlots = {};
      return {
        state,
        events: [{ type: 'cancel_requested', nodeId }],
      };
    });
    const evidence = [];
    for (const turn of turnsToCancel) {
      const node = nodeOf(run, turn.nodeId);
      const participant = participantOf(run, node.participantId);
      const adapter = this.#adapter(participant);
      let cancellation;
      try {
        cancellation = typeof adapter?.cancelTurn === 'function'
          ? await adapter.cancelTurn(turn)
          : { status: 'unknown' };
      } catch (error) {
        cancellation = {
          status: ['terminated', 'isolated'].includes(error?.status) ? error.status : 'unknown',
          message: error?.message || String(error),
        };
      }
      evidence.push({ turnId: turn.turnId, cancellation });
      if (!['terminated', 'isolated'].includes(cancellation?.status)) {
        const blocked = await this.store.transact(runId, {}, (state) => {
          const scheduler = ensureSchedulerState(state.run);
          const blockedValue = setBlocked(
            state.run,
            'effect_unknown',
            `cancellation of ${turn.turnId} did not provide termination evidence`,
            {
              continueCondition: 'resume after confirming the old turn terminated or isolating its effects',
              now: this.now(),
            },
          );
          scheduler.blocked = clone(blockedValue);
          return {
            state,
            events: [{ type: 'cancel_termination_unknown', turnId: turn.turnId }],
            result: blockedValue,
          };
        });
        return blockedResult(blocked);
      }
    }
    return this.store.transact(
      runId,
      {
        idempotencyKey: validated.details.idempotencyKey,
        requestDigest: requestDigest(validated.details.request),
      },
      (state) => {
        const scheduler = ensureSchedulerState(state.run);
        state.cancelling = false;
        if (nodeId) {
          const node = nodeOf(state.run, nodeId);
          if (node) node.status = 'cancelled';
          for (const turn of state.run.turns) {
            if (turn.nodeId === nodeId && ['active', 'waiting', 'effect_unknown'].includes(turn.status)) {
              turn.status = 'cancelled';
              turn.terminationEvidence = clone(
                evidence.find((item) => item.turnId === turn.turnId)?.cancellation || null,
              );
              if (turn.sessionKey) delete scheduler.executionSlots[turn.sessionKey];
            }
          }
        } else {
          state.cancelled = true;
          state.run.status = 'cancelled';
          scheduler.executionSlots = {};
          for (const turn of state.run.turns) {
            if (['active', 'waiting', 'effect_unknown'].includes(turn.status)) {
              turn.status = 'cancelled';
              turn.terminationEvidence = clone(
                evidence.find((item) => item.turnId === turn.turnId)?.cancellation || null,
              );
            }
          }
        }
        scheduler.blocked = null;
        state.run.blocked = null;
        return {
          state,
          events: [{ type: 'cancel_committed', nodeId }],
          receipt: completed('cancel', validated.details.request.requestId, {
            runId,
            nodeId,
            cancelled: true,
          }),
        };
      },
    );
  }

  #adapter(participant) {
    return this.adapters[participant?.participantId]
      || this.adapters[participant?.adapterId]
      || null;
  }

  async #prepareDispatch(runId, nodeId) {
    return this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const node = nodeOf(run, nodeId);
      const participant = participantOf(run, node.participantId);
      const messages = messageForParticipant(run, participant.participantId);
      if (node.status === 'waiting' && messages.length === 0) {
        return {
          state,
          events: [],
          result: null,
        };
      }
      const sessionKey = sessionKeyOf(participant);
      if (scheduler.executionSlots[sessionKey]) {
        return {
          state,
          events: [],
          result: null,
        };
      }
      const attempt = (node.attempt || 0) + 1;
      const turnId = `turn-${node.nodeId}-r${node.nodeRevision}-a${attempt}`;
      const inputSnapshot = inputSnapshotFor(run, node, messages);
      const turn = {
        turnId,
        nodeId: node.nodeId,
        nodeRevision: node.nodeRevision,
        participantId: participant.participantId,
        attempt,
        sessionKey,
        inputSnapshot,
        status: 'active',
        startedAt: new Date(this.now()).toISOString(),
        callRef: null,
      };
      run.turns.push(turn);
      node.status = 'running';
      node.attempt = attempt;
      node.wakePending = false;
      node.lastSeenSeq = messages.at(-1)?.seq || node.lastSeenSeq || 0;
      scheduler.executionSlots[sessionKey] = turnId;
      scheduler.turnCounter += 1;
      scheduler.dispatchGeneration = (scheduler.dispatchGeneration || 0) + 1;
      scheduler.dispatchIntents.push({
        dispatchId: `dispatch-${randomUUID()}`,
        turnId,
        nodeId: node.nodeId,
        participantId: participant.participantId,
        attempt,
        inputSnapshot: clone(inputSnapshot),
        sessionMode: scheduler.sessionHandles[sessionKey] ? 'resume' : 'open',
        intendedAt: new Date(this.now()).toISOString(),
      });
      clearBlocked(run);
      run.status = 'active';
      return {
        state,
        events: [{
          type: 'dispatch_intent',
          turnId,
          nodeId: node.nodeId,
          inputSnapshot: clone(inputSnapshot),
        }],
        result: {
          turn: clone(turn),
          node: clone(node),
          participant: clone(participant),
          controlRoot: run.controlRoot,
          sessionKey,
          existingSession: clone(scheduler.sessionHandles[sessionKey] || null),
          inputSnapshot: clone(inputSnapshot),
          authorizedInputs: authorizedInputsFor(run, node, messages),
          messages: clone(messages),
        },
      };
    });
  }

  async #persistSessionHandle(runId, sessionKey, sessionHandle) {
    await this.store.transact(runId, {}, (state) => {
      const scheduler = ensureSchedulerState(state.run);
      scheduler.sessionHandles[sessionKey] = clone(sessionHandle);
      return {
        state,
        events: [{ type: 'session_handle_bound', sessionKey }],
      };
    });
  }

  async #markEffectUnknown(runId, prepared, error, returned = null) {
    const callRef = error?.callRef || returned?.callRef || null;
    const message = error?.message || 'adapter returned an unknown side-effect state';
    await this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
      const node = nodeOf(run, prepared.node.nodeId);
      if (turn) {
        turn.status = 'effect_unknown';
        turn.callRef = callRef;
        turn.unknownReason = message;
        releaseTurnSlot(run, turn);
      }
      if (node) {
        node.status = 'effect_unknown';
        node.wait = null;
      }
      const blocked = setBlocked(
        run,
        'effect_unknown',
        `side effect for ${prepared.node.nodeId} is unknown: ${message}`,
        {
          continueCondition: 'resume after confirming the old turn terminated or isolating its side effects',
          now: this.now(),
        },
      );
      scheduler.blocked = clone(blocked);
      return {
        state,
        events: [{
          type: 'effect_unknown_paused',
          turnId: prepared.turn.turnId,
          callRef,
        }],
      };
    });
  }

  async #guardDispatch(runId, prepared) {
    const recovered = await this.store.recover(runId);
    const run = recovered.state.run;
    if (run.mode === 'worktree') {
      await assertRootBindingCurrent({
        controlRoot: run.controlRoot,
        runId,
        task: run.task,
      });
    }
    if (typeof this.authorizeDispatch === 'function') {
      const verdict = await this.authorizeDispatch({
        run: clone(run),
        node: clone(prepared.node),
        participant: clone(prepared.participant),
        inputSnapshot: clone(prepared.inputSnapshot),
      });
      if (verdict === false) {
        const error = new Error('dispatch authorization hook rejected the turn');
        error.code = 'dispatch_unauthorized';
        throw error;
      }
    }
  }

  async #markBindingGuardFailure(runId, prepared, error) {
    await this.store.transact(runId, {}, (state) => {
      const run = state.run;
      const scheduler = ensureSchedulerState(run);
      const turn = run.turns.find((item) => item.turnId === prepared.turn.turnId);
      const node = nodeOf(run, prepared.node.nodeId);
      if (turn) {
        turn.status = 'stale';
        releaseTurnSlot(run, turn);
      }
      if (node) node.status = 'pending';
      const blocked = setBlocked(
        run,
        error?.code || 'dispatch_unauthorized',
        error?.message || String(error),
        {
          continueCondition: 'verify the current root-task binding generation, then resume or revise the plan',
          now: this.now(),
        },
      );
      scheduler.blocked = clone(blocked);
      return {
        state,
        events: [{
          type: 'dispatch_blocked',
          turnId: prepared.turn.turnId,
          code: blocked.code,
        }],
      };
    });
  }

  async #dispatchNode(runId, nodeId) {
    const prepared = await this.#prepareDispatch(runId, nodeId);
    if (!prepared) return null;
    try {
      await this.#guardDispatch(runId, prepared);
    } catch (error) {
      await this.#markBindingGuardFailure(runId, prepared, error);
      return null;
    }
    const adapter = this.#adapter(prepared.participant);
    if (!adapter || typeof adapter.startTurn !== 'function') {
      await this.#markEffectUnknown(
        runId,
        prepared,
        new Error(`no startTurn adapter for participant ${prepared.participant.participantId}`),
      );
      return null;
    }

    let session = prepared.existingSession;
    let sessionMode = session ? 'resume' : 'open';
    if (session && typeof adapter.resumeSession === 'function') {
      try {
        session = await adapter.resumeSession(session, {
          controlRoot: prepared.controlRoot,
          runId,
          participantId: prepared.participant.participantId,
          nodeRevision: prepared.node.nodeRevision,
          planRevision: prepared.inputSnapshot.planRevision,
          inputSnapshot: prepared.inputSnapshot,
          authorizedInputs: prepared.authorizedInputs,
        });
      } catch (error) {
        if (
          error?.sideEffect === 'unknown'
          || !['native_resume_unavailable', 'capability_unsupported'].includes(error?.code)
        ) {
          await this.#markEffectUnknown(runId, prepared, error);
          return null;
        }
        sessionMode = 'rebuild';
        session = null;
      }
    } else if (session) {
      sessionMode = 'resume-handle';
    }
    if (!session) {
      try {
        session = await adapter.openSession({
          controlRoot: prepared.controlRoot,
          runId,
          participant: prepared.participant,
          nodeRevision: prepared.node.nodeRevision,
          planRevision: prepared.inputSnapshot.planRevision,
          inputSnapshot: prepared.inputSnapshot,
          authorizedInputs: prepared.authorizedInputs,
        });
      } catch (error) {
        await this.#markEffectUnknown(runId, prepared, error);
        return null;
      }
    }
    await this.#persistSessionHandle(runId, prepared.sessionKey, session);

    let adapterResult;
    try {
      adapterResult = await adapter.startTurn(session, {
        runId,
        controlRoot: prepared.controlRoot,
        participant: prepared.participant,
        node: prepared.node,
        turn: {
          turnId: prepared.turn.turnId,
          attempt: prepared.turn.attempt,
        },
        inputSnapshot: prepared.inputSnapshot,
        authorizedInputs: prepared.authorizedInputs,
        messages: prepared.messages,
        sessionMode,
      });
    } catch (error) {
      if (error?.sideEffect === 'unknown' || error?.code === 'turn_timeout') {
        await this.#markEffectUnknown(runId, prepared, error);
      } else {
        await this.report({
          root: prepared.node.controlRoot || '',
          action: 'report',
          runId,
          nodeId: prepared.node.nodeId,
          attempt: prepared.turn.attempt,
          turnId: prepared.turn.turnId,
          outcome: 'fail',
          requestId: `adapter-fail-${prepared.turn.turnId}`,
        }, {
          adapterResult: {
            body: { error: error?.message || String(error) },
          },
        });
      }
      return null;
    }

    if (adapterResult?.status === 'effect_unknown') {
      await this.#markEffectUnknown(runId, prepared, null, adapterResult);
      return null;
    }
    const outcome = adapterResult?.outcome || 'propose';
    const current = await this.store.recover(runId);
    const currentTurn = current.state.run.turns.find(
      (turn) => turn.turnId === prepared.turn.turnId,
    );
    if (currentTurn?.status !== 'active') {
      return null;
    }
    const reportReceipt = await this.report({
      root: prepared.controlRoot,
      action: 'report',
      runId,
      nodeId: prepared.node.nodeId,
      attempt: prepared.turn.attempt,
      turnId: prepared.turn.turnId,
      outcome,
      requestId: `adapter-report-${prepared.turn.turnId}`,
    }, {
      adapterResult: {
        body: adapterResult?.body ?? null,
        waitingOn: adapterResult?.waitingOn || [],
      },
    });
    if (reportReceipt.status === COLLAB_STATUSES.REJECTED) {
      await this.#markEffectUnknown(
        runId,
        prepared,
        new Error(`adapter result was rejected: ${reportReceipt.code}`),
        adapterResult,
      );
    }
    return reportReceipt;
  }
}
