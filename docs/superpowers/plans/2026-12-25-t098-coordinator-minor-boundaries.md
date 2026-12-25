---
title: "T098 协调器边界收尾实施计划"
status: 现行
---

# T098 Coordinator Minor Boundaries Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Normalize Linux zombie exits, name the startup heartbeat window accurately, report signal deaths, and bound process-kill settlement.

**Architecture:** Make small changes at the existing observation/capture boundaries. Preserve all fail-closed decisions and the current heartbeat mechanism; add test injection only at exported internal helpers.

**Tech Stack:** Node.js >=22, `node:test`, zero runtime dependencies.

**Spec:** `TASKS.md` T098; audit N-2～N-5 as summarized there.

## Global Constraints

- No permanent identity failure becomes retryable except Linux zombie/empty-cmdline exit races.
- The heartbeat change is semantic and diagnostic, not a new stage wall-clock limit.
- Normal process close behavior and public coordinator contracts stay compatible.
- Register new coordinator cases manually without running the case generator.

## Review Focus

- Z and X Linux states count as exited; ordinary running states remain alive.
- `empty_cmdline` becomes `process_exited` without changing EACCES.
- Existing `DEFAULT_STARTUP_PROGRESS_WAIT_MS` consumers keep a 20000ms alias.
- Signal death reports `daemonSignal` and no `code null` wording.
- Timeout and abort both settle if a killed child never emits close.

---

### Task 1: Linux zombie normalization

**Files:**
- Modify: `src/engines/collab/coordinator.mjs`
- Test: `scripts/smoke-collab-coordinator.mjs`

**Interfaces:**
- Produces: `processAlive(pid, {platform, readStat})`; default behavior uses real `/proc` only on Linux.

- [ ] Add `writer_inventory_treats_linux_zombie_stat_as_exited` with injected Z/X and running stat records; verify RED on Z/X.
- [ ] Extend the existing Linux missing-argv case with `empty_cmdline -> process_exited`; verify RED.
- [ ] Implement Linux Z/X detection and empty-cmdline exit normalization.
- [ ] Run both cases and existing Darwin/Linux exit-race cases; expect PASS.

### Task 2: Heartbeat semantics and signal-death diagnostic

**Files:**
- Modify: `src/engines/collab/coordinator.mjs`
- Test: `scripts/smoke-collab-coordinator.mjs`

**Interfaces:**
- Produces: `DEFAULT_STARTUP_HEARTBEAT_WAIT_MS = 20000`; retains `DEFAULT_STARTUP_PROGRESS_WAIT_MS` as an equal compatibility alias.

- [ ] Add `coordinator_startup_heartbeat_window_has_compatible_public_constants`; verify the new export is absent before implementation.
- [ ] Add `coordinator_spawned_daemon_signal_exit_fails_fast`, using a real daemon preloader that SIGTERMs itself; expect the old `code null` wording.
- [ ] Rename heartbeat diagnostic wording and format signal exits as `signal SIGTERM`, preserving exit-code diagnostics.
- [ ] Run both new cases and the existing daemon-exit case; expect PASS.

### Task 3: Bounded kill settlement

**Files:**
- Modify: `src/engines/collab/coordinator.mjs`
- Test: `scripts/smoke-collab-coordinator.mjs`

**Interfaces:**
- Produces: exported internal `spawnCapture(command, args, {spawnProcess, killSettleMs, signal, timeoutMs})`; defaults retain real spawn and 2000ms settlement.

- [ ] Add `writer_inventory_capture_settles_when_killed_process_never_closes` for timeout and abort with a fake child that never emits close; verify RED.
- [ ] Add bounded kill-settle timers and clear all timers/listeners on settlement.
- [ ] Run the new case and existing real abort/reap case; expect PASS.

### Task 4: Gate registration and verification

**Files:**
- Modify: `scripts/fixtures/collab/collab-gate-cases-v1.json`

- [ ] Register all new cases and POSIX skip policy manually.
- [ ] Run the focused cases, full coordinator and host suites, gate self-test, full `npm test`, and dual-root verify before session end.
