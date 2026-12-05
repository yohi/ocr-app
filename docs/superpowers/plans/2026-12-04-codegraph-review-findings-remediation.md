# CodeGraph Review Findings Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Correct the verified edge cases in the offline OCR review, structural-context, benchmark, and evidence pipelines without widening any external-data or model-execution permissions.

**Architecture:** Keep each fix at its current module boundary and add focused `node:test` regressions before changing production code. Group changes by independently testable subsystem; preserve fail-closed behavior and existing workflow interfaces.

**Tech Stack:** Node.js ES modules, `node:test`, Git fixtures, injected command runners.

**Spec:** `docs/superpowers/specs/2026-12-04-codegraph-offline-evidence-mode-design.md`; benchmark reporting contract in `docs/superpowers/evidence/2026-12-03-codegraph-review-intelligence-benchmark.md`.

## Global Constraints

- Do not execute real model comparisons, send PR/source data to an external service, or enable production activation.
- Keep additional-source authorization denied by default and bind any authorized read to the selected side and snapshot.
- Preserve complete changed-line coverage, prompt-byte limits, and the 100-batch cap.
- Treat Docker/CodeGraph output as untrusted; cleanup failure or an unverified snapshot must not be reported as usable.
- Do not assert or rewrite historical Owner approval without an authoritative approval record.

## Review Focus

- Git diff metadata and hunk bodies that resemble file headers, including EOF and add/delete/rename mode cases — Task 1.
- Batch plans that violate file, byte, record, or prompt bounds, including after context reduction — Task 2.
- Deadline, timeout, snapshot residue, and cleanup failures at every isolation boundary — Task 3.
- Partial structural results, unresolved impact anchors, relation caps, and nested symbols — Task 4.
- Offline fixture provenance, snapshot-bound evidence authorization, and accurate paired-comparison accounting — Tasks 2, 4, and 5.

---

### Task 1: Diff parsing and batch splitting

**Files:**
- Modify: `.github/workflows/scripts/ocr-diff-files.mjs`
- Test: `.github/workflows/scripts/ocr-diff-files.test.mjs`
- Modify: `.github/workflows/scripts/ocr-review-batches.mjs`
- Test: `.github/workflows/scripts/ocr-review-batches.test.mjs`

**Interfaces:**
- Preserve the public `parseReviewDiff()` and `groupFilesIntoBatches()` contracts.

- [x] Add regressions for `--- ` / `+++ ` text inside hunks, add/delete mode records, differing old/new modes on rename/copy records, and trailing newline handling.
- [x] Run the focused tests and confirm each new regression fails for the reported behavior.
- [x] Fix parsing so only file-header metadata updates path hints, mode records reflect all old/new mode changes, and EOF separators are not treated as changed lines.
- [x] Add a split regression proving each post-metadata-removal chunk respects `maxDiffChars`; fix chunk sizing to measure emitted text.
- [x] Change the test `diff()` helper to preserve final LF and assert the boundary case.
- [x] Run `node --test .github/workflows/scripts/ocr-diff-files.test.mjs .github/workflows/scripts/ocr-review-batches.test.mjs`.
- [x] Commit as `fix: 差分解析とバッチ分割の境界条件を修正`.

### Task 2: Compiler validation and offline Evidence boundary

**Files:**
- Modify: `.github/workflows/scripts/ocr-review-context-compiler.mjs`
- Test: `.github/workflows/scripts/ocr-review-context-compiler.test.mjs`
- Test: `.github/workflows/scripts/ocr-review-pipeline.test.mjs`

**Interfaces:**
- Keep `compileReviewBatches()`, `validateBatchPlan()`, and their result shapes compatible with current callers.
- Keep offline compilation, if present, separate from production-facing compilation and validation.

- [x] Add regressions for malformed `expectedRecords`, `maxFilesPerBatch` at and over the limit, high-context candidates that preserve changed lines, and prompt-byte overflow that only re-splits an oversized batch.
- [x] Verify the existing offline-fixture tests prove production compilation/DTO drop the fixture and real-only plan validation rejects offline-compiled batches.
- [x] Run the focused tests and confirm the new cases fail for the reported behavior.
- [x] Implement safe failure-record extraction, file-count validation, valid context reduction, and targeted batch re-splitting; verify the existing real/offline Evidence boundary remains fail-closed.
- [x] Run `node --test .github/workflows/scripts/ocr-review-context-compiler.test.mjs .github/workflows/scripts/ocr-review-pipeline.test.mjs`.
- [x] Commit as `fix: レビューバッチ計画の検証を強化`.

### Task 3: Snapshot and isolated-run lifecycle

**Files:**
- Modify: `.github/workflows/scripts/build-structural-context.mjs`
- Test: `.github/workflows/scripts/build-structural-context.test.mjs`
- Modify: `.github/workflows/scripts/prepare-ocr-review-context.mjs` (validated excluded-rename source binding)
- Test: `.github/workflows/scripts/prepare-ocr-review-context.test.mjs`

**Interfaces:**
- Preserve the existing structural-context result schema and injected runner interfaces.

- [x] Add regressions for failed probe-canary cleanup, partial-only side aggregation, deadline expiry between probe and init, timeout errors reported as `SIGTERM`/`killed`, and probe failure that must not invoke init.
- [x] Add regressions for rename-source exclusions, snapshot write/chmod residue, and overlapping tree paths; make the CPU fixture assert the intended limit field without duplicate keys.
- [x] Run the focused test file and confirm new regressions fail for the reported reasons.
- [x] Ensure cleanup failures are reflected in the returned result, partial evidence remains `partial`, expired work is recorded and not started, and timeout classification covers Node `execFile` results.
- [x] Make tree-path collision detection bounded by path depth/entry count rather than all-pairs comparison; ensure failed snapshot materialization leaves no trusted side.
- [x] Run `node --test .github/workflows/scripts/build-structural-context.test.mjs`.
- [x] Commit as `fix: 構造コンテキストの隔離と期限処理を堅牢化`.

### Task 4: Structural impact and evidence projection

**Files:**
- Modify: `.github/workflows/scripts/build-structural-context.mjs`
- Modify: `.github/workflows/scripts/ocr-structural-context.mjs`
- Test: `.github/workflows/scripts/ocr-structural-context.test.mjs`
- Test: `.github/workflows/scripts/build-structural-context.test.mjs`

**Interfaces:**
- Preserve existing relation names and evidence DTO fields unless a regression requires a narrowly scoped additive diagnostic.

- [x] Add regressions for missing impact-anchor IDs, the exact relation cap, ambiguous summaries with no selected anchor, file-node projection, and nested symbol ranges.
- [x] Run the focused tests and confirm new regressions fail.
- [x] Preserve discovered symbols while marking unresolved impact as partial/unresolved; stop relation collection exactly at the cap; do not emit unanchored summaries; explicitly handle file dependency nodes; resolve nested candidates without discarding an otherwise uniquely bounded changed symbol.
- [x] Run `node --test .github/workflows/scripts/ocr-structural-context.test.mjs .github/workflows/scripts/build-structural-context.test.mjs`.
- [ ] Commit as `fix: 構造Evidenceのアンカーと上限を修正`.

### Task 5: Benchmark accounting, source authorization, and canonical diff

**Files:**
- Modify: `.github/workflows/scripts/ocr-codegraph-benchmark.mjs`
- Test: `.github/workflows/scripts/ocr-codegraph-benchmark.test.mjs`
- Modify: `.github/workflows/scripts/ocr-review-evidence.mjs`
- Test: `.github/workflows/scripts/ocr-review-evidence.test.mjs`
- Modify: `.github/workflows/scripts/prepare-ocr-review-context.mjs`
- Test: `.github/workflows/scripts/prepare-ocr-review-context.test.mjs`
- Test: `.github/workflows/scripts/ocr-phase-a-attempt-gate.test.mjs`

**Interfaces:**
- Preserve benchmark summary fields, denied-by-default source authorization, and snapshot resolution output.

- [ ] Add regressions for failed-run precedence in `unpairedReason`, deduplication after run identity validation, `excludedRuns` containing only comparison-excluded runs, and non-empty required fixture `relatedContext`.
- [ ] Add regressions binding authorization requests to side and commit SHA, preserving lone CR as content while normalizing CRLF, using explicit rename detection in canonical diff generation, and constructing a valid Phase A test attempt from its actual prompt/mode contract.
- [ ] Run the focused tests and confirm new regressions fail.
- [ ] Correct benchmark slot/exclusion accounting and fixture validation; bind authorization to the requested snapshot; normalize only CRLF; specify rename detection; repair the gate test fixture.
- [ ] Run `node --test .github/workflows/scripts/ocr-codegraph-benchmark.test.mjs .github/workflows/scripts/ocr-review-evidence.test.mjs .github/workflows/scripts/prepare-ocr-review-context.test.mjs .github/workflows/scripts/ocr-phase-a-attempt-gate.test.mjs`.
- [ ] Commit as `fix: benchmark比較とEvidence認可を正確化`.

### Task 6: Contract tests and evidence documentation

**Files:**
- Test: `.github/workflows/scripts/ocr-review-pipeline.test.mjs`
- Test: `.github/workflows/scripts/ocr-phase-a-attempt-gate.test.mjs`
- Modify: `docs/superpowers/evidence/2026-12-03-codegraph-review-intelligence-benchmark.md`
- Review only: `docs/superpowers/plans/2026-12-03-codegraph-review-intelligence.md`

**Interfaces:**
- Do not change workflow approval state or claim historical Owner approval without a verifiable record.

- [ ] Add a pipeline regression with a complete batch plan and a successful adapter response that omits its receipt; assert the pipeline fails after the adapter call.
- [ ] Correct the benchmark evidence text so `plannedComparisonSlots` absence and an empty pair set match implementation behavior.
- [ ] Leave the historical Owner checkpoint unchanged unless an authoritative approval record is found; record this as intentionally unresolved rather than infer approval from the code-change authorization.
- [ ] Run all tests named by Tasks 1–6 and the repository's script test suite.
- [ ] Commit as `docs: benchmark evidenceの説明を実装に合わせる`.

### Final verification and delivery

- [ ] Run the complete relevant `.github/workflows/scripts/*.test.mjs` suite and retain the output.
- [ ] Review the final diff and run a fresh whole-branch code review.
- [ ] Fix any Critical/Important findings test-first; record deferred minor findings.
- [ ] Verify the branch is clean, commit history is scoped, and the configured upstream is the requested push destination.
- [ ] Push the completed commits to the approved current branch.
