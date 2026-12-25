---
title: "T099 时序偶发定位与修复计划"
status: 现行
---

# T099 Timing Flake Closeout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove test-infrastructure races that intermittently fail otherwise correct collaboration suites on macOS and Windows.

**Architecture:** Observe real transaction, ref, process, and filesystem events instead of high-frequency polling. Keep product behavior unchanged; make cleanup failures visible and retry only bounded filesystem-removal races.

**Tech Stack:** Node.js >=22, `node:test`, `fs.watch`, zero runtime dependencies.

**Spec:** `TASKS.md` T099; negative results recorded in T096–T098 LOG entries.

## Global Constraints

- Do not relax product assertions or hide a failing command response.
- Preserve the original durable-acceptance and control-plane responsiveness checks.
- Keep all waits bounded and report early command/shutdown failures directly.
- Do not run the static case generator; case names should remain stable unless a new regression is required.

## Review Focus

- Windows slow-command acceptance no longer competes with repeated `store.recover` calls.
- Early `test_command` errors include the actual response and fail immediately.
- Finalize chmod happens after the code ref changes without spawning Git every millisecond.
- Host restart never hides a failed shutdown.
- Filesystem waits/retries remain bounded and preserve cleanup guarantees.

---

### Task 1: Durable acceptance events in coordinator responsiveness test

**Files:**
- Modify: `scripts/smoke-collab-coordinator.mjs`

**Interfaces:**
- Test-only store wrapper observes successful `test-command:<run>:<key>` transactions and exposes per-key promises.

- [ ] Preserve the existing CI failure evidence and add a RED fixture check showing early non-OK slow responses are not surfaced by the old polling loop.
- [ ] Replace disconnect and slow-command store polling with transaction-completion events and explicit early-response diagnostics.
- [ ] Run the coordinator responsiveness case five times locally; expect all durable acceptance and control assertions to pass without probe counts.

### Task 2: Ref and process lifecycle events

**Files:**
- Modify: `scripts/smoke-collab-finalize.mjs`
- Modify: `scripts/smoke-collab-host.mjs`

- [ ] Replace the finalize 1ms `git rev-parse` interval with a parent-directory `fs.watch` on the task branch ref; verify code commit still happens before the forced control failure.
- [ ] Add a strict host-stop path for restart, using the existing process-identity shutdown wait and surfacing errors; cleanup-only stops remain tolerant.
- [ ] Run `failed_control_commit_is_recovered_once` and the host restart case repeatedly; expect no watcher-induced timeout or restart race.

### Task 3: Bounded probe and directory cleanup

**Files:**
- Modify: `scripts/smoke-collab-coordinator.mjs`
- Modify: `scripts/smoke-worktrees.mjs`

- [ ] Use the shared bounded path wait for the abort PID file and surface an early discovery failure instead of the former one-second deadline.
- [ ] Replace the one-shot synchronous `.git` removal with async bounded `rm` retries for transient directory-mutation errors.
- [ ] Stress the abort case and full worktree suite; expect real reap behavior and all worktree assertions to remain green.

### Task 4: Full verification and Windows evidence

**Files:**
- Modify: `scripts/fixtures/collab/collab-gate-cases-v1.json` only if case identities change.

- [ ] Run focused suites, gate self-test, full `npm test`, and dual-root verify before session end.
- [ ] After integration, use repeated Windows CI executions of the responsiveness case and require a final 15/15 main run; preserve any remaining failure with its exact response.
