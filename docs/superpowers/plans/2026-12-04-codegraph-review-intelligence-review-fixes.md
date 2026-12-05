# CodeGraph Review Intelligence Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the offline self-review findings, preserve review progress for excluded binary files, and isolate fixed synthetic Evidence from production compilation without enabling model attempts or additional data egress.

**Architecture:** The production compiler, DTO builder, batch validator, and batch runner use only real Evidence normalized against fixed snapshots and explicit legacy scope. A separately named offline compiler entrypoint preserves fixed synthetic DTO/prompt tests, but its output is rejected by real batch validation. The impact parser retains safe, unique top-level affected summaries without inventing graph IDs, and excludes ambiguous summaries. The Git change ledger represents `-/-` numstat entries as zero-line binary records, accepted only when OpenCodeReview marks them excluded with the exact `binary` status and reason.

**Tech Stack:** Node.js ES modules, `node:test`, GitHub Actions YAML, `actionlint`.

**Spec:** `docs/superpowers/specs/2026-12-03-codegraph-review-intelligence-design.md` (especially §§5.1, 6.1–6.2); Task 4 also implements `docs/superpowers/specs/2026-12-04-codegraph-offline-evidence-mode-design.md`.

## Global Constraints

- Keep `authorizeSource(...)` fail-closed with `ADDITIONAL_EGRESS_NOT_APPROVED`.
- Keep the Phase A attempt gate fail-closed; do not run a model, dispatch a workflow, or send data externally.
- Bind CodeGraph records to the `InternalContext` snapshot identity and verified review scope before projecting any evidence.
- Never accept a bare projected symbol as compiler input; the fixed offline synthetic fixture remains the only offline exception.
- Do not execute PR code or add dependencies.
- Preserve complete diff coverage and existing DTO/prompt limits.
- Treat binary changes as excluded metadata only; never allow a binary record into the reviewable selection.
- Keep the offline synthetic Evidence fixture out of production compilation, plan validation, and batch execution.

## Review Focus

- Evidence from a stale or mismatched base/head snapshot is rejected by the compiler.
- A canonical symbol not in the explicit legacy authorization scope is rejected; relation/source metadata cannot leak into DTO evidence.
- Bare DTO-shaped evidence cannot enter compilation or batch validation.
- Unique ID-less top-level affected summaries are preserved with the fixed `affected` relation; conflicting identities are omitted and diagnosed.
- Oversized, malformed, unsafe, or anchor-identical top-level summaries remain excluded.
- Mixed text/binary changes proceed only when every binary path is explicitly excluded; malformed binary numstat and reviewable binary paths remain fail-closed.
- The fixed offline fixture is accepted only through an explicitly offline compiler entrypoint; production compilation, batch validation, and execution reject it.

---

### Task 1: Snapshot-bound evidence projection

**Files:**
- Modify: `.github/workflows/scripts/ocr-review-context-compiler.mjs`
- Modify: `.github/workflows/scripts/run-batched-review.mjs`
- Modify: `.github/workflows/ocr-engine.yml`
- Test: `.github/workflows/scripts/ocr-review-context-compiler.test.mjs`
- Test: `.github/workflows/scripts/run-batched-review.test.mjs`
- Test: `.github/workflows/scripts/ocr-review-pipeline.test.mjs`

**Interfaces:**
- `compileReviewBatches({ context, evidence, ... })` consumes raw evidence records.
- `validateBatchPlan({ context, batches, evidence, ... })` re-normalizes and re-projects those records against the current snapshots and explicit legacy scope.
- `runBatchedReview({ context, batches, evidence, ... })` forwards the raw records to plan validation.

- [x] Add failing tests for a current-snapshot symbol authorized by explicit legacy scope, stale/mismatched records, unapproved records, relation/source stripping, and rejection of bare projected symbols.
- [x] Run the compiler and batch-review tests to confirm the new assertions fail for the current implementation.
- [x] Normalize raw records with `normalizeEvidence({ records, snapshots })`, use `projectAuthorizedEvidence({ mode: 'real', legacyScope })`, and keep the exact fixed synthetic fixture on the offline path.
- [x] Separate internal authorized-projection DTO construction from raw-input normalization; revalidate plans against the raw evidence supplied to `runBatchedReview`.
- [x] Wire `structural.evidenceRecords` through compiler, plan validation, and batch-review validation without changing the always-deny attempt gate or source authorization.
- [x] Run the focused tests and confirm only scope-authorized, snapshot-bound symbols can appear in DTO evidence.

### Task 2: ID-less top-level impact summaries

**Files:**
- Modify: `.github/workflows/scripts/ocr-structural-context.mjs`
- Test: `.github/workflows/scripts/ocr-structural-context.test.mjs`

**Interfaces:**
- `parseImpactJson(source, options)` continues returning `related` entries; ID-less summaries use `id: null` and the fixed `affected` relation.

- [x] Add failing tests for a unique, safe top-level ID-less summary and for ambiguous/unsafe summaries.
- [x] Run the structural-context tests to confirm the new assertions fail for the current implementation.
- [x] Sanitize top-level summaries using the existing path/name/line bounds; deduplicate unique identities, exclude anchor-identical entries, and omit conflicting identities with a deterministic issue.
- [x] Run the focused tests and confirm existing ID-backed caller/callee/affected output is unchanged.

### Task 3: Excluded binary change-ledger handling

**Files:**
- Modify: `.github/workflows/scripts/ocr-diff-files.mjs`
- Modify: `.github/workflows/scripts/opencodereview-contract.mjs`
- Test: `.github/workflows/scripts/ocr-diff-files.test.mjs`
- Test: `.github/workflows/scripts/opencodereview-contract.test.mjs`

**Interfaces:**
- `readChangedFiles({ snapshots, cwd, runCommand })` represents an exact `-/-` numstat entry as `{ insertions: 0, deletions: 0, binary: true }`; ordinary records remain unchanged.
- `validateBoundPreview({ preview, snapshots, changedFiles, ruleDigest })` binds a binary ledger record only to an excluded preview record with `status: 'binary'` and `exclude_reason: 'binary'`.

- [x] Add failing tests proving a mixed text/binary change ledger returns the text counts and a zero-line binary record, and that only the exact `-/-` pair is treated as binary.
- [x] Add failing preview-contract tests proving excluded binary records are accepted while reviewable binary records, wrong status/reason, nonzero binary counts, and nonbinary/binary mismatches fail closed.
- [x] Run the focused tests and confirm the current implementation fails on binary numstat and lacks binary preview binding.
- [x] Parse `-/-` as binary metadata with zero line counts; keep malformed partial-dash records invalid and preserve Git's path/status identity.
- [x] Extend bound-preview validation to require binary records to be excluded as `status: binary`, `exclude_reason: binary`; leave nonbinary status/count matching unchanged.
- [x] Run focused parser and preview-contract tests; verify existing reviewable text selection is unaffected.

### Task 4: Explicit offline-only Evidence compiler

**Files:**
- Modify: `.github/workflows/scripts/ocr-review-context-compiler.mjs`
- Test: `.github/workflows/scripts/ocr-review-context-compiler.test.mjs`
- Test: `.github/workflows/scripts/run-batched-review.test.mjs`

**Interfaces:**
- `compileReviewBatches(input)` remains production-only and always uses snapshot-and-scope-checked real Evidence normalization.
- `compileOfflineReviewBatches(input)` is a separately named offline entrypoint that accepts only `OFFLINE_SYNTHETIC_EVIDENCE` and projects it to the approved DTO shape.
- `buildModelReviewDTO()` and `validateBatchPlan()` remain real-only; `runBatchedReview()` always validates through the real-only path and never accepts an offline mode argument.

- [x] Add failing tests proving the production compiler and DTO builder drop the fixed offline fixture by default.
- [x] Add failing tests proving the explicit offline compiler still projects the fixed fixture into the approved DTO, while `validateBatchPlan()` rejects that offline-generated plan.
- [x] Add a failing `runBatchedReview()` test proving an offline-generated plan is rejected before the batch adapter is invoked.
- [x] Run the focused compiler and batch-runner tests and confirm the production compiler/validator/runner currently accept the fixture.
- [x] Extract a shared private compilation implementation with an explicit internal Evidence mode; wire `compileReviewBatches()` to `real` and the named offline entrypoint to `offline`.
- [x] Keep `buildModelReviewDTO()` and `validateBatchPlan()` fixed to real normalization; do not pass an offline mode through `runBatchedReview()`.
- [x] Run focused tests and confirm real authorized Evidence still projects while offline plans cannot reach execution.

### Final verification

- [x] Run all workflow-script tests with the repository's existing test command; confirm zero failures.
- [x] Run `actionlint .github/workflows/ocr-engine.yml`.
- [x] Run `git diff --check`.
- [x] Inspect the final diff to confirm no model attempt, workflow dispatch, external review, extra-source authorization, or attempt-gate relaxation occurred.
