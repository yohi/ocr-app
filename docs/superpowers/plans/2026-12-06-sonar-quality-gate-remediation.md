# SonarCloud Quality Gate Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Track the remediation of PR #160's SonarCloud findings without changing behavior or thresholds.

**Architecture:** Extract repeated test fixtures and host/routing setup into test-only helpers, keeping scenario-specific assertions in their current tests. Refactor Phase A compilation into named internal helpers and simplify the flagged control flow with behavior preserved.

**Tech Stack:** Node.js ES modules, `node:test`, SonarCloud, actionlint.

**Spec:** `docs/superpowers/specs/2026-12-06-sonar-quality-gate-remediation-design.md`

## Global Constraints

- Keep Sonar's existing new-code duplication threshold at 3%; do not exclude tests from analysis.
- Preserve test scenarios, assertions, workflow behavior, and the Phase A authorization boundary.
- Do not modify unrelated untracked user files in the PR worktree.

## Review Focus

- Partial structural analysis must retain terminal boundary failures rather than downgrade to Legacy — covered by the existing boundary tests.
- Fully non-adoptable evidence must still downgrade safely to Legacy — covered by the existing workflow tests.
- Shared test helpers must not accidentally share mutable state across tests — keep fixture factories returning fresh objects.
- Routing/host test harness extraction must preserve exact prompt and execution-receipt assertions — covered by integration and pipeline tests.
- Optional chaining and loop simplifications must preserve behavior for absent optional values and both authorized record paths — covered by existing compiler tests.

---

### Task 1: Extract repeated structural-context test fixtures

**Files:**
- Create: `.github/workflows/scripts/phase-a-test-helpers.mjs`
- Modify: `.github/workflows/scripts/build-structural-context.test.mjs`

**Interfaces:**
- Produces fixture factories for Phase A context, changed-record sets, and boundary-result assertions, returning fresh objects for each call.

- [ ] **Step 1: Add helper-level tests** in `build-structural-context.test.mjs` for fresh fixture instances and both single-/multi-record inputs.
- [ ] **Step 2: Run the focused test** with `node --test .github/workflows/scripts/build-structural-context.test.mjs`; verify any newly specified helper contract fails before implementation.
- [ ] **Step 3: Extract the repeated context construction and assertion setup** used by the four boundary/fallback tests into named fixture factories in `phase-a-test-helpers.mjs`.
- [ ] **Step 4: Run the focused test file** and confirm all prior boundary, fallback, and evidence assertions still pass.

### Task 2: Deduplicate Phase A integration and routing test harnesses

**Files:**
- Modify: `.github/workflows/scripts/phase-a-test-helpers.mjs`
- Modify: `.github/workflows/scripts/ocr-phase-a-integration.test.mjs`
- Modify: `.github/workflows/scripts/ocr-review-pipeline.test.mjs`
- Modify: `.github/workflows/scripts/ocr-phase-a-attempt-gate.test.mjs`

**Interfaces:**
- Extend test helpers with shared mocked child, route decision, authorized routing configuration, and prompt-bound attempt factories as needed by callers.
- Keep scenario assertions and scenario-specific model/file counts local to each test.

- [ ] **Step 1: Identify repeated setup blocks** reported by Sonar in the named files and map each to a helper signature before replacing call sites.
- [ ] **Step 2: Extract identical host/routing fixtures** to test-only helpers; parameterize only values that differ by scenario.
- [ ] **Step 3: Simplify repeated attempt-gate test setup** with a fresh valid binding factory while retaining the existing malformed identity and prompt variants.
- [ ] **Step 4: Run the three focused test files** with `node --test` and verify their exact prompt, gate, and receipt assertions pass.

### Task 3: Reduce Phase A production maintainability findings

**Files:**
- Modify: `.github/workflows/scripts/ocr-phase-a-workflow.mjs`
- Modify: `.github/workflows/scripts/ocr-review-pipeline.test.mjs`
- Modify: `.github/workflows/scripts/build-structural-context.test.mjs`

**Interfaces:**
- Keep exported `preparePhaseACompilation(options)` signature and result/error contract unchanged.
- Extract reason validation and authorized-evidence selection into private helpers.

- [ ] **Step 1: Add or confirm assertions** for disabled mode, authorization failure, boundary failure, Legacy downgrade, and authorized CodeGraph evidence using current public outcomes.
- [ ] **Step 2: Run `.github/workflows/scripts/ocr-review-pipeline.test.mjs`** and establish the existing contract is covered before refactoring.
- [ ] **Step 3: Extract private helpers** to reduce `preparePhaseACompilation` Cognitive Complexity below 16 without altering returned values or thrown codes.
- [x] **Step 4: Remove the flow-neutral `continue`** (`javascript:S3626`) in `.github/workflows/scripts/ocr-phase-a-workflow.mjs`. SonarCloud's PR #160 analysis reports this finding as closed; the current implementation has no `continue` in that module, so no further code change is required for this item.
- [ ] **Step 5: Replace the Sonar-flagged safe nested checks with optional chaining** only where null/undefined behavior is identical.
- [ ] **Step 6: Run the focused review-pipeline and structural-context tests** and confirm all contract assertions pass.

### Task 4: Verify the Quality Gate remediation

**Files:**
- Verify only; no planned source changes.

- [ ] **Step 1: Run all script tests** with `node --test --test-reporter=tap .github/workflows/scripts/*.test.mjs`; require zero failures.
- [ ] **Step 2: Run `actionlint .github/workflows/ocr-engine.yml`** and require success.
- [ ] **Step 3: Run `git diff --check`** and require success.
- [ ] **Step 4: Run a fresh SonarCloud analysis** and confirm `new_duplicated_lines_density` is at or below 3% and no new issues are introduced.
