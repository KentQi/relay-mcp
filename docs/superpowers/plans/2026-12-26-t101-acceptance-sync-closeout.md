---
title: "T101 验收执行与同步投影收口实施计划"
status: 现行
---

# T101 Acceptance and Sync Closeout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Require independently executed acceptance for every extra completed task and make synchronization free of duplicate command execution, date-only rewrites, and silent START.md drift.

**Architecture:** Extend the existing acceptance gate with an opt-in execution requirement used only by `done_tasks`; keep command red-light handling diagnostic rather than executable. Reuse sync's existing date normalization and add a read-only START.md comparison to the existing sync report.

**Tech Stack:** Node.js >=22, ESM, `node:test`, zero runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-12-26-t101-acceptance-sync-closeout-design.md`

## Global Constraints

- Work only in the T101 executionRoot; controlRoot TASKS/LOG changes are made by relay session_end.
- Preserve the 16-tool public schema and all legacy single-task acceptance behavior.
- Do not auto-overwrite START.md or execute a next-task whitelisted command.
- Write and observe failing behavior tests before production edits.

## Review Focus

- Extra task with free-text or TypeScript-only acceptance: reject because no command actually ran; pinned in Task 1.
- Main task plus project `scripts.test`: preserve existing behavior; pinned by the existing smoke suite in Task 1.
- Whitelisted next-task command with filesystem side effects: zero executions during handoff; pinned in Task 1.
- CRLF/project-specific START.md equal to its rendered template: no false drift warning; pinned in Task 2.
- Real entry-file drift beyond the generation date: still back up and rewrite; existing sync-backup cases in Task 2.

---

### Task 1: Acceptance execution integrity

**Files:**
- Modify: `scripts/smoke.mjs`
- Modify: `src/engines/session.mjs`

**Interfaces:**
- Consumes: existing `acceptanceGate(root, doneTask, cfg, executionRoot, options)` and `redLightCheck(...)`.
- Produces: optional `requireExecution: boolean` in acceptance options; extra tasks pass `true`. Return shape remains `{lines, fails, executed, notes, code}`.

- [ ] Add real per-task `.mjs` acceptance fixtures to the existing multi-task success cases and assert each fixture ran.
- [ ] Add a multi-task case whose extra task has only `验收: npm test`; assert rejection, unchanged TASKS/LOG, and retained claim locks.
- [ ] Add a whitelisted next-task command that appends a marker; assert session_end leaves the marker absent and reports validation without execution.
- [ ] Run `node scripts/smoke.mjs`; require the new zero-execution and duplicate-side-effect assertions to fail for the stated reasons.
- [ ] Implement `requireExecution` only for extra tasks and replace whitelisted red-light command execution with a non-executing diagnostic.
- [ ] Re-run `node scripts/smoke.mjs`; require zero failures.

### Task 2: Idempotent and honest synchronization

**Files:**
- Modify: `scripts/smoke-sync-backup.mjs`
- Modify: `src/engines/sync.mjs`

**Interfaces:**
- Consumes: `normalizeDates`, `buildVars`, `renderTemplate`, and the existing sync report.
- Produces: date-only sync no-op and a `START.md 手工合并` report section when an existing file differs from its rendered template.

- [ ] Add a fixture whose AGENTS.md generation date is changed to `2000-01-01`; assert sync preserves bytes and creates no backup.
- [ ] Add a stale START.md fixture; assert sync reports manual merge guidance and preserves bytes. Add an up-to-date control with CRLF and assert no drift warning.
- [ ] Run `node scripts/smoke-sync-backup.mjs`; require only the new assertions to fail.
- [ ] Apply normalized comparison in sync mode and add rendered START.md drift reporting without writes.
- [ ] Re-run `node scripts/smoke-sync-backup.mjs`; require zero failures.

### Task 3: Documentation and closeout verification

**Files:**
- Modify: `README.md`
- Modify: `START.md`
- Modify: `AGENTS.md`
- Modify: `templates/AGENTS.md.tpl`
- Modify: `skills/relay-protocol/SKILL.md`
- Modify: `docs/operations.md`
- Modify: `docs-design/CONTRACT.md`
- Modify: `CHANGELOG.md`

- [ ] Document independent extra-task acceptance, non-executing next-command checks, manual START.md merging, and date-only sync idempotence.
- [ ] Run `node scripts/smoke-compat.mjs`, `node scripts/smoke-doctor.mjs`, `node scripts/smoke.mjs`, and `node scripts/smoke-sync-backup.mjs`.
- [ ] Run full `npm test` and CLI `relay_verify --full` from the executionRoot; preserve any negative result exactly.
- [ ] Review `git diff --check`, comments, and final status before relay session_end.
