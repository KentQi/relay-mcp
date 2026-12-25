---
title: "T100 ACP 适配器快照迁移计划"
status: 现行
---

# T100 ACP Adapter Snapshot Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reapply the reviewed generic ACP core and MiniMax/dsh factories on current main while preserving the Kimi compatibility contract.

**Architecture:** Move the common ACP state machine into `adapters/acp.mjs`, bind provider identity in factory-owned descriptors, and keep `kimi-acp.mjs` as a compatibility re-export. Extend Host allowlists and offline gate coverage without registering local accounts or claiming real MiniMax/dsh handshakes.

**Tech Stack:** Node.js >=22, `node:test`, JSONL JSON-RPC 2.0, zero runtime dependencies.

**Spec:** `TASKS.md` T100; `docs/superpowers/plans/2026-12-10-relay-harness-collaboration.md` Task P4; snapshot `5fba9a950d02aa4260e1f8d57a3f415d2c47aa75`.

## Global Constraints

- Rebase behavior onto `fdcd9ef`; do not develop from the snapshot's old parent.
- Migrate the five snapshot regression cases before production code and observe their missing-module RED.
- Preserve Kimi API exports and existing execution-fence, permission, resume, cancel, and result semantics.
- Do not run `node scripts/collab-gate-cases.mjs --write`; add the five case identities manually.
- MiniMax must confirm `permissionMode=default` before prompt; dsh must use fresh configuration after transport restart and avoid duplicate active `session/resume` attachment.
- MiniMax/dsh evidence is offline-fixture only. Real dispatch still requires measured installation, account, model, fence, and user-authorization evidence.

## Review Focus

- A provider cannot smuggle another factory's adapter ID, transport, agent name, or unofficial evidence origin; `acp_peer_factories_bind_identity_transport_and_host_evidence` owns this.
- MiniMax permission changes before a serialized turn must block `session/prompt`; the two `minimax_*` cases own this.
- A transport restart must not reuse stale model/permission configuration; `acp_peers_require_fresh_configuration_after_transport_restart` owns this.
- dsh active sessions must resume without a duplicate provider attachment; `acp_peers_measure_prompt_resume_and_close_with_separate_identities` owns this.
- Existing Kimi consumers must keep working through the compatibility entry; the full `smoke-collab-kimi-acp.mjs` and stdio suites own this.

---

### Task 1: Regression and gate RED

**Files:**
- Modify: `scripts/smoke-collab-kimi-acp.mjs`
- Modify: `scripts/smoke-collab-kimi-acp-stdio.mjs`
- Modify: `scripts/smoke-collab-gate.mjs`
- Modify: `scripts/smoke-plugin.mjs`
- Modify: `scripts/collab-gate-evidence.mjs`
- Modify: `scripts/e2e-collab.mjs`
- Modify: `scripts/fixtures/collab/collab-gate-cases-v1.json`

**Interfaces:**
- Consumes: existing transport harness, measured profile, execution-fence fixture, and gate provider-canary contracts.
- Produces: five named ACP regression cases and offline canaries for `mcode` and `dsh`.

- [ ] Apply only the snapshot's test-harness and fixture changes; replace the dsh evidence URL with `https://github.com/deepseek-ai/deepseek-harness/blob/main/packages/bundle/acp-app/README.md`.
- [ ] Run `node --test --test-name-pattern='^(acp_peer|minimax_)' scripts/smoke-collab-kimi-acp.mjs` and require RED from missing `src/engines/collab/adapters/acp.mjs` in all five cases.
- [ ] Commit the RED tests and this plan without production adapter changes.

### Task 2: Shared ACP implementation GREEN

**Files:**
- Create: `src/engines/collab/adapters/acp.mjs`
- Modify: `src/engines/collab/adapters/kimi-acp.mjs`
- Modify: `src/engines/collab/adapters/kimi-acp-stdio.mjs`
- Modify: `src/engines/collab/adapters/jsonl-rpc.mjs`
- Modify: `src/engines/collab/adapter-authority.mjs`
- Modify: `src/engines/collab/host.mjs`

**Interfaces:**
- Produces: `createKimiAcpAdapter(options)`, `createMiniMaxAcpAdapter(options)`, `createDshAcpAdapter(options)`, `registeredAcpAdapterAuthority(adapter)`, and `createAcpStdioTransport(options)`.
- Preserves: `KIMI_ACP_PROTOCOL_VERSION`, `createKimiAcpAdapterFactory`, and `registeredKimiAcpAdapterAuthority(adapter)` through the compatibility entry.

- [ ] Port the snapshot production files whose pre-change content matches their snapshot parent.
- [ ] Manually merge Host factories, official evidence origins, profile fields, and URL-prefix validation with current coordinator startup behavior.
- [ ] Run the five focused cases and require 5/5 PASS; then run the complete Kimi ACP and ACP stdio suites.
- [ ] Run `node scripts/smoke-collab-gate.mjs` and `node scripts/smoke-plugin.mjs`; fix only migration-caused failures.
- [ ] Commit the production migration after GREEN.

### Task 3: Document evidence boundaries and close out

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: actual offline test and Host configuration behavior.

- [ ] Document `kimi-acp`, `minimax-acp`, and `dsh-acp`, explicitly labeling MiniMax/dsh versions as offline fixture values and linking only verified official references.
- [ ] Run `node --test --test-name-pattern='^gate_plan_binds_static_case_inventory_and_platform_policy$' scripts/smoke-collab-gate.mjs`, dual-root `./verify`, focused integration suites, and complete `npm test` through the relay exit gate.
- [ ] Self-review the final diff for unintended Kimi behavior changes, stale comments, case-list drift, and unsupported real-handshake claims.
- [ ] Merge `relay/T100` with `--no-ff`, push main, and require final 15/15 CI together with the T099 Windows evidence.
