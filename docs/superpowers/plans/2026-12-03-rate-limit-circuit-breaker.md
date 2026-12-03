# OCR Rate-Limit Circuit Breaker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop later OCR review batches after every authorized candidate in one batch is rate-limited, and only allow `OCR_LLM_MODEL` as the terminal candidate when its pinned certification and CLI inventory are approved.

**Architecture:** `antigravity-host.mjs` will return an internal rate-limit-exhausted signal only after the authorized candidate chain ends in 429 failures; a `WeakSet`-backed marker keeps model JSON from forging it or serializing it. `run-batched-review.mjs` will stop after recording that failed batch and merge only attempted batches, preserving incomplete coverage as failure. `run-routing-review.mjs` will pre-check the terminal candidate using the existing pinned certification and inventory evidence, disable only an unapproved terminal candidate, and emit a fixed diagnostic.

**Tech Stack:** Node.js ES modules, `node:test`, existing routing catalog and pinned-certification validators.

**Spec:** `docs/superpowers/specs/2026-12-03-rate-limit-circuit-breaker-design.md`

## Global Constraints

- Do not change the model catalog, certification evidence, CLI inventory, or GitHub Variables.
- Do not run an unapproved model or bypass an approval check for `OCR_LLM_MODEL`.
- Never treat a review with unattempted batches as successful.
- Preserve existing per-model retry/backoff and authorization revalidation.
- Do not add raw provider output to public diagnostics or audit events.

## Review Focus

- One candidate is rate-limited but another authorized candidate succeeds: continue the candidate chain; test in the Host candidate-order tests.
- One authorized candidate has a non-429 failure and another gets 429: do not raise the all-candidates-rate-limited signal; test with mixed candidate failures.
- A circuit break leaves expected files uncovered: the merged result must remain failed with incomplete coverage; test in `run-batched-review.test.mjs`.
- Audit persistence fails while recording the final candidate's 429: preserve the internal stop signal while keeping the review failed as `AUDIT_INCOMPLETE`; test in `antigravity-host.test.mjs`.
- An unapproved terminal model is unused because the routed model succeeds: preserve routed success and do not pass the terminal candidate; test in `run-routing-review.test.mjs`.
- An unapproved terminal is omitted after the primary fails: keep trying eligible routed fallbacks; test in `antigravity-host.test.mjs`.
- Model output contains a field named `rateLimitExhausted`: do not treat it as the internal batch-stop signal; test in `run-batched-review.test.mjs`.
- A terminal model is approved at startup but revoked or the CLI identity changes before spawn: preserve per-spawn authorization revalidation; retain and run existing revocation/identity tests.

---

### Task 1: Propagate a rate-limit exhaustion signal and stop later batches

**Files:**
- Modify: `.github/workflows/scripts/antigravity-host.mjs`
- Test: `.github/workflows/scripts/antigravity-host.test.mjs`
- Create: `.github/workflows/scripts/ocr-rate-limit-signal.mjs`
- Modify: `.github/workflows/scripts/run-batched-review.mjs`
- Test: `.github/workflows/scripts/run-batched-review.test.mjs`

**Interfaces:**
- Host result: `markRateLimitExhausted(result)` records a failed review object in a private `WeakSet` only when every authorized candidate in its completed chain ended in a structured 429/rate-limited failure.
- Batch runner consumes `isRateLimitExhausted(result)`; after appending that failed batch result, it must stop invoking later batches. A JSON field with the same name is not a stop signal. The normal merge remains responsible for the final result and must return failure when files remain uncovered.

- [x] **Step 1: Add the failing Host test**

Add a test named `runHost marks exhaustion only when all authorized candidates are rate limited`. Use the certified primary plus an allowed fallback, return structured `RESOURCE_EXHAUSTED` / HTTP 429 errors for both, and assert both model IDs were attempted, the review failed, and `isRateLimitExhausted(result) === true`. Add a mixed-failure case proving a non-429 candidate prevents the signal, plus an audit failure on the terminal attempt and on host completion proving the signal survives without changing the fail-closed `AUDIT_INCOMPLETE` result.

- [x] **Step 2: Run the focused Host tests and verify the expected failure**

Run: `node --test --test-name-pattern="marks exhaustion only|mixed-failure" .github/workflows/scripts/antigravity-host.test.mjs`

Expected: the new assertions fail because no exhaustion signal is returned.

- [x] **Step 3: Implement the minimal Host signal**

Track whether each completed authorized candidate ended in a structured 429 failure. Preserve candidate order, retry behavior, audit events, and per-spawn authorization. Mark only the terminal failed result in the `WeakSet` when all candidates in the chain ended rate-limited.

- [x] **Step 4: Verify the focused Host tests pass**

Run: `node --test --test-name-pattern="marks exhaustion only|mixed-failure" .github/workflows/scripts/antigravity-host.test.mjs`

Expected: both new tests pass.

- [x] **Step 5: Add the failing batch-runner test**

Add a test named `stops after a batch exhausts all authorized models without reporting success`. Provide at least three batches; return a failed result marked with `markRateLimitExhausted` from the first; assert only one invocation occurred and the merged result is failed with `BATCH_REVIEW_INCOMPLETE`. Add a companion case proving a plain model response containing `rateLimitExhausted: true` cannot stop later batches.

- [x] **Step 6: Run the focused batch-runner test and verify the expected failure**

Run: `node --test --test-name-pattern="stops after a batch exhausts" .github/workflows/scripts/run-batched-review.test.mjs`

Expected: the test fails because later batches are still invoked.

- [x] **Step 7: Implement the minimal batch stop**

After appending the current batch result, break the loop only when `isRateLimitExhausted(result)` is true. Leave `mergeBatchResults` as the source of final status and coverage.

- [x] **Step 8: Verify focused tests pass**

Run: `node --test .github/workflows/scripts/run-batched-review.test.mjs`

Expected: every test passes; the stopped review remains failed and incomplete.

### Task 2: Pre-check the terminal model and safely report an unapproved candidate

**Files:**
- Modify: `.github/workflows/scripts/run-routing-review.mjs`
- Test: `.github/workflows/scripts/run-routing-review.test.mjs`
- Modify: `.github/workflows/scripts/antigravity-host.mjs`
- Test: `.github/workflows/scripts/antigravity-host.test.mjs`
- Modify: `.github/workflows/scripts/ocr-public-failure.mjs`
- Test: `.github/workflows/scripts/ocr-public-failure.test.mjs`
- Modify: `.github/workflows/ocr-engine.yml`
- Test: `.github/workflows/scripts/ocr-routing-workflow.test.mjs`

**Interfaces:**
- `runRoutingReview` validates the route terminal ID with `isPinnedTerminalModelApproved(catalog, modelId, evidence)` before calling the Host. If not approved, it emits exactly `OCR_TERMINAL_MODEL_SKIPPED reason=not_approved` and omits `terminalDefaultModel` while keeping the authorized primary/fallback route.
- `runHost` treats a missing terminal candidate as disabled but continues through authorized routed fallbacks in off+Decision mode; a supplied candidate must still match `OCR_LLM_MODEL` and pass the existing `authorizeBeforeSpawn` revalidation before execution.
- `parseTerminalModelDiagnostic(line)` returns `{ status: 'skipped', reason: 'not_approved' }` only for the exact fixed diagnostic. The workflow logs the status without including the model ID or raw error text.

- [x] **Step 1: Add the failing routing test**

Add a test named `off-mode opt-in skips an unapproved terminal before calling Host`. Use a valid certified primary/fallback route and an unapproved or inventory-missing terminal ID. Assert the routed model still succeeds, `terminalDefaultModel` is absent from Host options, and the fixed skip diagnostic is emitted.

- [x] **Step 2: Run the focused routing test and verify the expected failure**

Run: `node --test --test-name-pattern="skips an unapproved terminal" .github/workflows/scripts/run-routing-review.test.mjs`

Expected: the test fails because the unapproved terminal is currently passed through to Host.

- [x] **Step 3: Implement the pre-check and Host opt-out**

Use the existing pinned certification and exact CLI inventory evidence from the initial revalidation. Keep `authorizeBeforeSpawn` checks intact for an approved terminal. When terminal approval fails, omit the terminal candidate and emit only the fixed diagnostic; adjust Host terminal activation so omission does not invalidate the otherwise valid route.

- [x] **Step 4: Verify routing and Host terminal tests pass**

Run: `node --test --test-name-pattern="terminal|final fallback|unapproved" .github/workflows/scripts/run-routing-review.test.mjs .github/workflows/scripts/antigravity-host.test.mjs`

Expected: the new test and existing approved-terminal/revocation tests pass; no unapproved terminal is spawned.

- [x] **Step 5: Add the fixed-diagnostic parser test**

Add a test proving the exact `OCR_TERMINAL_MODEL_SKIPPED reason=not_approved` line parses to the fixed status and that attacker-controlled variants or appended text are rejected.

- [x] **Step 6: Run the parser test and verify the expected failure**

Run: `node --test --test-name-pattern="terminal model diagnostic" .github/workflows/scripts/ocr-public-failure.test.mjs`

Expected: the test fails because the parser does not exist.

- [x] **Step 7: Implement diagnostic recognition and workflow recording**

Add the exact-match parser and update the workflow's `onDiagnostic` handler to persist only the fixed `not_approved` status. Include that status in the existing routing summary without logging the model ID. Extend the workflow source test to assert the handler and summary wiring.

- [x] **Step 8: Verify diagnostic and workflow tests pass**

Run: `node --test --test-name-pattern="terminal model diagnostic" .github/workflows/scripts/ocr-public-failure.test.mjs .github/workflows/scripts/ocr-routing-workflow.test.mjs`

Expected: exact fixed diagnostics are accepted; malformed variants are ignored.

### Task 3: Full verification

**Files:** No additional production files.

- [x] **Step 1: Run the full workflow-script test suite**

Run: `node --test .github/workflows/scripts/*.test.mjs`

Expected: all workflow-script tests pass.

- [x] **Step 2: Review the final diff and status**

Run: `git diff --check` and `git status --short`.

Expected: no whitespace errors; implementation changes are limited to the workflow and script files, the new plan and its approved design spec are present, and pre-existing untracked documents remain untouched.

## Final Review Fixes

- Separate terminal-candidate inclusion from off+Decision routed-fallback traversal so skipping an unapproved terminal does not block an authorized fallback.
- Carry circuit-breaker state through a process-local `WeakSet`, not a model-visible JSON property.
- Preserve the marker through fail-closed audit errors when the final authorized candidate has already returned a structured 429; keep the public result failed as `AUDIT_INCOMPLETE`.
- Verify review findings with RED→GREEN regression tests and the full workflow-script suite.
