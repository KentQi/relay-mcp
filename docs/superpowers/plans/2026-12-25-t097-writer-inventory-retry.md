---
title: "T097 写入者清点重试收尾实施计划"
status: 现行
---

# T097 Writer Inventory Retry Closeout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve inventory diagnostics, bound retry delay and startup-wide work, and prove persistent raw-argv changes remain rejected.

**Architecture:** Keep the existing three closed proofs and per-coverage three-attempt limit. Add an optional shared attempt counter supplied by `startCoordinator`, plus plain diagnostic records and bounded backoff inside the current retry loop.

**Tech Stack:** Node.js >=22, `node:test`, zero runtime dependencies.

**Spec:** `TASKS.md` T097; PR #15 audit M-5～M-9 as summarized in that task.

## Global Constraints

- A successful coverage call still requires one complete closed inventory; coordinator startup still requires three.
- Permanent failures and unregistered active writers are never retried.
- The retry phase retains its 4000ms budget and cancellation/cleanup behavior.
- Manually register new coordinator cases in `scripts/fixtures/collab/collab-gate-cases-v1.json`; do not run the generator.

## Review Focus

- Budget exhaustion before a new coverage call must fail closed with the real total attempt count.
- Backoff is part of the retry budget and must not start overlapping inventories.
- Failure history must be plain serializable data and retain the first error.
- Success results expose attempts and delays without changing writer validation.
- Persistent raw-argv changes must exhaust attempts and remain `writer_coverage_unknown`.

---

### Task 1: Diagnostics and bounded backoff

**Files:**
- Modify: `src/engines/collab/store.mjs`
- Test: `scripts/smoke-collab-coordinator.mjs`

**Interfaces:**
- Produces: `inventoryFailures: Array<{attempt,message,code,stage,reason,difference,unresolved}>`, `inventoryRetryDelaysMs: number[]`, and `inventoryAttempts` on coverage outcomes.

- [ ] Write `writer_inventory_preserves_each_transient_failure_diagnostic`; assert the final error retains all three attempt records and the first stage/message.
- [ ] Run the test with `node --test --test-name-pattern=writer_inventory_preserves_each_transient_failure_diagnostic scripts/smoke-collab-coordinator.mjs`; expect missing history.
- [ ] Write `writer_inventory_waits_with_bounded_backoff_between_attempts`; assert one retry, a recorded 100ms delay, and at least 80ms between attempts.
- [ ] Verify this second test is red, then implement plain failure snapshots and 100/200ms backoff charged to the existing retry budget.
- [ ] Run both tests and the existing retry-budget tests; expect PASS.

### Task 2: Startup-wide attempt cap

**Files:**
- Modify: `src/engines/collab/store.mjs`
- Modify: `src/engines/collab/coordinator.mjs`
- Test: `scripts/smoke-collab-coordinator.mjs`

**Interfaces:**
- Consumes: `assertLegacyWriterCoverage(root, {writerInventory, inventoryBudget})`.
- Produces: `inventoryBudget = {attempts: 0, maxAttempts: 6}` created once per `startCoordinator`; failures expose `inventoryTotalAttempts` and `inventoryBudgetExhausted`.

- [ ] Write `writer_inventory_startup_has_a_shared_attempt_budget`: two coverage calls each consume three attempts before closing; the third coverage must fail without a seventh inventory call.
- [ ] Run it and expect six calls to be exceeded or the wrong failure shape.
- [ ] Thread one six-attempt budget through the three startup coverage calls while leaving standalone coverage at three attempts.
- [ ] Run the new case and existing startup/inventory cases; expect PASS and exactly six calls in the new case.

### Task 3: Persistent raw-argv rejection and gate registration

**Files:**
- Test: `scripts/smoke-collab-coordinator.mjs`
- Modify: `scripts/fixtures/collab/collab-gate-cases-v1.json`

- [ ] Add `writer_inventory_rejects_raw_argv_changes_on_every_attempt`, using the real live-process fixture and changing argv at every classification barrier.
- [x] Verify RED against isolated base `5035866`, where `inventoryFailures` is absent; the current implementation passes and the raw-argv guard itself is unchanged.
- [ ] Assert startup fails with `writer_coverage_unknown`, exactly three attempts, every observed error is raw-argv related, and the first failure remains in history.
- [ ] Register all new cases in the main gate list; register the POSIX raw-argv case in its POSIX-only positive list.
- [ ] Run the four new cases, the full coordinator suite, gate-manifest checks, `npm test`, and dual-root verify before session end.
