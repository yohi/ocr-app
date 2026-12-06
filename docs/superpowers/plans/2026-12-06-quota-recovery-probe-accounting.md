# OCR quota recovery probe accounting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make per-pool recovery probe accounting correct across pre-launch failures, cooldown clearing, and TTL parsing.

**Architecture:** Keep cooldown marks/expiry separate from workflow-scoped probe usage. `evaluate` reserves a probe; the host cancels that reservation only when authorization or executable validation ends before spawn. Pool usage survives cooldown clearing, while launched probe failures remain consumed.

**Tech Stack:** Node.js ES modules and `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-06-quota-recovery-probe-accounting-design.md`

## Global Constraints

- `MAX_RECOVERY_PROBES` remains `1`.
- `DEFAULT_POOL_TTL_MS` remains 5 minutes and `MAX_POOL_TTL_MS` remains 30 minutes.
- A launched recovery probe continues to consume budget on failure.
- Authorization, executable attestation, diagnostic formats, and fallback order remain unchanged.

## Review Focus

- Authorization denial after a recovery reservation but before spawn refunds that reservation; test in `antigravity-host.test.mjs`.
- Executable identity validation failure before spawn refunds the reservation; test in `antigravity-host.test.mjs`.
- A launched probe failure remains consumed; retain the existing recovery-probe regression in `antigravity-host.test.mjs`.
- Clearing cooldown after a successful probe does not reset usage when a later rate limit is observed in the same pool; test in `review-quota-pools.test.mjs`.
- Unsafe negative TTL input clamps down while unsafe positive input clamps up; test in `review-quota-pools.test.mjs`.

---

### Task 1: Refund unstarted recovery probes

**Files:**
- Modify: `.github/workflows/scripts/review-quota-pools.mjs`
- Test: `.github/workflows/scripts/review-quota-pools.test.mjs`
- Modify: `.github/workflows/scripts/antigravity-host.mjs`
- Test: `.github/workflows/scripts/antigravity-host.test.mjs`

**Interfaces:**
- Add `cancelRecoveryProbe(modelId)` to quota-pool state. It clears a pending reservation and refunds exactly its reserved count; it does not affect a probe after `observeOtherFailure` or `observeRateLimited` has settled it.
- The host invokes cancellation only on pre-spawn failure paths. Spawned probe failures continue through existing accounting.

- [x] **Step 1: Add failing state and host regressions**

Add tests proving a canceled reservation can be evaluated again and that recovery-probe authorization denial and executable identity failure do not consume the pool budget or invoke spawn.

- [x] **Step 2: Verify the focused regressions fail**

Run: `node --test --test-name-pattern="cancel|recovery probe.*authorization|recovery probe.*executable" .github/workflows/scripts/review-quota-pools.test.mjs .github/workflows/scripts/antigravity-host.test.mjs`

Expected: the missing cancellation behavior leaves the reservation pending or consumed.

- [x] **Step 3: Implement cancellation at pre-spawn exits**

Add cancellation to quota-pool state and the host's authorization, executable-validation, and synchronous spawn-failure paths. Do not refund after a child has been spawned.

- [x] **Step 4: Verify Task 1 regressions and existing probe-failure tests**

Run: `node --test --test-name-pattern="recovery probe|quota pool" .github/workflows/scripts/review-quota-pools.test.mjs .github/workflows/scripts/antigravity-host.test.mjs`

Expected: unstarted probes are refunded; started probe failures remain consumed.

### Task 2: Preserve usage across cooldown clearing

**Files:**
- Modify: `.github/workflows/scripts/review-quota-pools.mjs`
- Test: `.github/workflows/scripts/review-quota-pools.test.mjs`

- [x] **Step 1: Add the failing same-pool regression**

Use a recovery probe successfully, clear the cooldown, observe another rate limit through a different model in the same pool, advance past TTL, and assert evaluation is blocked with `probes_exhausted`.

- [x] **Step 2: Verify the regression fails**

Run: `node --test --test-name-pattern="usage survives cooldown clearing" .github/workflows/scripts/review-quota-pools.test.mjs`

Expected: the current implementation allows a second recovery probe.

- [x] **Step 3: Preserve usage independently from cooldown state**

Keep workflow-scoped per-pool usage when `clearPool` removes cooldown state. Have `observeRateLimited` and `evaluate` use the preserved count; leave current mark/expiry semantics intact.

- [x] **Step 4: Verify Task 2 and existing quota-pool tests**

Run: `node --test .github/workflows/scripts/review-quota-pools.test.mjs`

Expected: all quota-pool tests pass, including the exhausted-after-TTL case.

### Task 3: Clamp non-positive TTL before safe-integer validation

**Files:**
- Modify: `.github/workflows/scripts/review-quota-pools.mjs`
- Test: `.github/workflows/scripts/review-quota-pools.test.mjs`

- [x] **Step 1: Add failing TTL boundary assertions**

Assert a very large negative integer string clamps to `1`, while a very large positive integer string clamps to `MAX_POOL_TTL_MS`.

- [x] **Step 2: Verify the negative-boundary assertion fails**

Run: `node --test --test-name-pattern="TTL|ttl" .github/workflows/scripts/review-quota-pools.test.mjs`

Expected: the unsafe negative value currently clamps to `MAX_POOL_TTL_MS`.

- [x] **Step 3: Reorder the clamp checks**

Return the lower bound for `parsed <= 0` before checking safe-integer status; retain the upper-bound behavior for positive unsafe integers.

- [x] **Step 4: Verify Task 3**

Run: `node --test --test-name-pattern="TTL|ttl" .github/workflows/scripts/review-quota-pools.test.mjs`

Expected: all TTL boundary tests pass.

### Task 4: Full verification and delivery

**Files:** No additional product files.

- [x] **Step 1: Run the full workflow-script test suite**

Run: `node --test .github/workflows/scripts/*.test.mjs`

Expected: all workflow-script tests pass.

- [x] **Step 2: Check patch and working tree**

Run: `git diff --check` and `git status --short`.

Expected: no whitespace errors and only the planned spec, plan, source, and test files changed.

- [ ] **Step 3: Commit and push**

Create a Japanese Conventional Commit message with the `fix:` type and push the current branch `feature/quota-pool-aware-fallback` to its configured origin. Do not force-push.
