# CodeGraph Offline Evidence Mode Boundary

## Intent

Prevent the fixed offline synthetic Evidence fixture from entering the production review compiler and batch-execution path, while preserving offline tests of its approved DTO/prompt projection.

## Root Cause

`normalizeEvidenceInput()` currently tries the offline fixture projection before snapshot and legacy-scope validation. The same helper is used by `compileReviewBatches()`, `buildModelReviewDTO()`, and `validateBatchPlan()`, so the fixed fixture is accepted by the generic production-facing APIs without an explicit offline boundary.

## Approaches

1. **Separate entrypoints (selected):** keep `compileReviewBatches()` real-only and add an explicitly named offline compilation entrypoint for the exact fixed fixture. `buildModelReviewDTO()`, `validateBatchPlan()`, and `runBatchedReview()` remain real-only. This preserves end-to-end offline DTO/prompt tests while making the production path unambiguous.
2. **Mode parameter on shared APIs:** add `evidenceMode` to production-facing functions and require workflow callers to pass `real`. This is a smaller diff, but leaves offline mode selectable through the same API used by production.
3. **Remove compiler-level offline fixture coverage:** retain only the lower-level fixture projection test. This is simpler but no longer verifies the full DTO/prompt projection offline.

## Design

- `compileReviewBatches()` always normalizes raw evidence against the current snapshots and explicit legacy authorization scope.
- A separately named `compileOfflineReviewBatches()` may normalize only the module-fixed synthetic fixture for offline DTO/prompt tests; it is not wired into the workflow.
- `buildModelReviewDTO()` and `validateBatchPlan()` do not accept an offline mode. Batch-plan validation reprojects supplied raw Evidence through the real snapshot-and-scope path.
- `runBatchedReview()` continues to use that real-only validation and must reject a plan carrying the module-fixed synthetic offline Evidence before invoking any adapter. This is content-based revalidation, not rejection based solely on which compiler entrypoint produced the plan.
- The workflow calls only `compileReviewBatches()`. Existing source authorization, attempt denial, diff coverage, and send boundaries remain unchanged.

## Verification

- The production compiler drops the offline fixture without explicit offline entrypoint use.
- The explicit offline compiler retains only the approved projected symbol for fixture-based DTO/prompt tests.
- Real plan validation rejects a plan containing the fixed offline synthetic Evidence; `runBatchedReview()` rejects that plan before adapter invocation. A plan compiled through the offline entrypoint without that fixture is not rejected solely by its compilation provenance.
- Existing snapshot-bound authorized Evidence remains projectable, and all workflow-script tests pass.

## Non-goals

No model attempts, external Evidence/source sends, workflow dispatches, activation changes, network calls, publication, or push. This does not grant offline fixture Evidence any production authorization.
