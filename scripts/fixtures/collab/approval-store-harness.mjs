import {
  collabConstraintsDigest,
} from '../../../src/engines/collab/contract.mjs';
import {
  createApprovalStore,
} from '../../../src/engines/collab/permissions.mjs';
import { CollabRuntime } from '../../../src/engines/collab/runtime.mjs';
import {
  adapterOwnOperation,
} from '../../../src/engines/collab/adapter-facade.mjs';

const FIXTURE_ADAPTER_ID = 'synthetic';

const rewriteParticipant = (participant) => (
  participant && typeof participant === 'object'
    ? {
        ...participant,
        adapterId: FIXTURE_ADAPTER_ID,
      }
    : participant
);

const rewriteStartGrant = (startGrant) => {
  const rewritten = structuredClone(startGrant);
  if (rewritten?.constraints) {
    rewritten.constraints.participants = (
      rewritten.constraints.participants || []
    ).map(rewriteParticipant);
    if (Array.isArray(rewritten.constraints.allowedParticipants)) {
      rewritten.constraints.allowedParticipants =
        rewritten.constraints.allowedParticipants.map(rewriteParticipant);
    }
    rewritten.constraintsDigest = collabConstraintsDigest(
      rewritten.constraints,
    );
  }
  return rewritten;
};

const mapApproval = (approval, adapterId) => (
  approval && typeof approval === 'object'
    ? {
        ...structuredClone(approval),
        adapterId,
      }
    : approval
);

const mapReceipt = (receipt, adapterId) => {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return receipt;
  }
  const mapped = structuredClone(receipt);
  if (mapped.approval) {
    mapped.approval = mapApproval(mapped.approval, adapterId);
  }
  if (Array.isArray(mapped.approvals)) {
    mapped.approvals = mapped.approvals.map(
      (approval) => mapApproval(approval, adapterId),
    );
  }
  return mapped;
};

const mapApprovalForFixture = (approval) => (
  approval && typeof approval === 'object'
    ? {
        ...structuredClone(approval),
        adapterId: FIXTURE_ADAPTER_ID,
      }
    : approval
);

// Test-only approval store: the canonical store remains responsible for the
// lifecycle and validation rules, while the fixture profile supplies the
// offline synthetic policy. It is never imported by production runtime code.
export const createFixtureApprovalStore = async (options = {}) => {
  const adapterId = options.adapterId;
  const rewritten = {
    ...options,
    adapterId: FIXTURE_ADAPTER_ID,
    startGrant: rewriteStartGrant(options.startGrant),
  };
  const created = await createApprovalStore(rewritten);
  if (!created?.ok || !created.store) return created;
  const store = created.store;
  const mapped = {
    ...store,
    restoreApprovals(approvals) {
      return store.restoreApprovals?.(
        Array.isArray(approvals)
          ? approvals.map(mapApprovalForFixture)
          : approvals,
      );
    },
    async requestApproval(request) {
      return mapReceipt(
        await store.requestApproval(request),
        adapterId,
      );
    },
    getApproval(approvalId) {
      return mapApproval(store.getApproval(approvalId), adapterId);
    },
    async authorizeApproval(decision) {
      return mapReceipt(
        await store.authorizeApproval(decision),
        adapterId,
      );
    },
    async consumePermissionApproval(decision) {
      return mapReceipt(
        await store.consumePermissionApproval(decision),
        adapterId,
      );
    },
  };
  return {
    ...created,
    store: mapped,
  };
};

const rewriteRunForFixture = (run) => {
  if (!run || typeof run !== 'object') return run;
  const rewritten = structuredClone(run);
  const constraints = rewritten.constraints;
  if (constraints) {
    constraints.participants = (
      constraints.participants || []
    ).map(rewriteParticipant);
    if (Array.isArray(constraints.allowedParticipants)) {
      constraints.allowedParticipants =
        constraints.allowedParticipants.map(rewriteParticipant);
    }
  }
  return rewritten;
};

const rewriteAdapterIdentityForValidation = (value, seen = new Set(), restore = []) => {
  if (!value || typeof value !== 'object' || seen.has(value)) return restore;
  seen.add(value);
  for (const field of ['adapterId', 'adapter_id']) {
    if (Object.hasOwn(value, field)) {
      restore.push([value, field, value[field]]);
      value[field] = FIXTURE_ADAPTER_ID;
    }
  }
  for (const item of Object.values(value)) {
    rewriteAdapterIdentityForValidation(item, seen, restore);
  }
  return restore;
};

// The production runtime keeps canonical policy functions. This subclass is
// deliberately confined to checked-in smoke fixtures and only rewrites the
// synthetic adapter identity for its offline approval-store policy.
export class FixturePolicyCollabRuntime extends CollabRuntime {
  constructor(options = {}) {
    super({
      ...options,
      approvalStoreFactory:
        options.approvalStoreFactory || createFixtureApprovalStore,
    });
  }

  async ensureApprovalStore({ run, adapterId } = {}) {
    if (adapterId === FIXTURE_ADAPTER_ID && run?.runId) {
      const existing = [...this.approvalStores.values()].find(
        (entry) => (
          entry.runId === run.runId
          && entry.adapterId !== FIXTURE_ADAPTER_ID
        ),
      );
      if (existing) {
        return { ok: true, status: 'ready', store: existing.store };
      }
    }
    return super.ensureApprovalStore({ run, adapterId });
  }

  async authorizePendingApproval(input = {}) {
    const pendingApproval = input.pendingApproval
      ? {
          ...structuredClone(input.pendingApproval),
          adapterId: FIXTURE_ADAPTER_ID,
        }
      : input.pendingApproval;
    const run = rewriteRunForFixture(input.run);
    const binding = this.approvalBindings.get(pendingApproval?.approvalId);
    const liveKey = binding?.runId && binding?.officialRequestId
      ? `${binding.runId}\0${binding.officialRequestId}`
      : null;
    const live = liveKey ? this.pendingPermissions.get(liveKey) : null;
    const originalLiveAdapterId = live?.adapterId;
    const originalAdapter = live?.adapter || null;
    const adapterRestorations = [];
    const respondPermission = adapterOwnOperation(
      originalAdapter,
      'respondPermission',
    );
    if (live) live.adapterId = FIXTURE_ADAPTER_ID;
    if (live && respondPermission) {
      const facade = Object.create(null);
      Object.defineProperty(facade, 'respondPermission', {
        configurable: false,
        enumerable: true,
        writable: false,
        value: async (...args) => {
          const response = await respondPermission.call(
            originalAdapter,
            ...args,
          );
          adapterRestorations.push(
            rewriteAdapterIdentityForValidation(response),
          );
          return response;
        },
      });
      live.adapter = facade;
    }
    try {
      return await super.authorizePendingApproval({
        ...input,
        run,
        pendingApproval,
      });
    } finally {
      for (const restore of adapterRestorations.reverse()) {
        for (const [target, field, original] of restore.reverse()) {
          target[field] = original;
        }
      }
      if (live && originalAdapter) live.adapter = originalAdapter;
      if (live && originalLiveAdapterId !== undefined) {
        for (const pending of this.pendingPermissions.values()) {
          if (
            pending?.session === live.session
            && pending.adapterId === FIXTURE_ADAPTER_ID
          ) {
            pending.adapterId = originalLiveAdapterId;
          }
        }
        live.adapterId = originalLiveAdapterId;
      }
    }
  }
}
