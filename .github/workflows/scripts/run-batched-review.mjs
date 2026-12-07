import { validateBatchPlan, splitTimedOutReviewBatch } from './ocr-review-context-compiler.mjs';
import { mergeBatchResults } from './ocr-review-batches.mjs';
import { isRateLimitExhausted } from './ocr-rate-limit-signal.mjs';
import { isReviewTimeout } from './ocr-review-timeout-signal.mjs';
import { reviewStopCode } from './review-head-guard.mjs';

const MAX_BATCHES = 100;
const ATTEMPT_STATUSES = new Set(['success', 'failed', 'denied']);

function failure(message) {
  return {
    status: 'failed',
    coverage: 0,
    findings: [],
    message,
  };
}

function reviewablePaths(context) {
  const selected = context?.internalContext?.verifiedSelection?.reviewableFiles;
  if (!Array.isArray(selected)) return null;
  const paths = selected.map(file => file?.path);
  if (paths.some(path => typeof path !== 'string' || path.length === 0)
    || new Set(paths).size !== paths.length) return null;
  return paths;
}

function reportReceipt(receipt, onExecutionReceipt) {
  if (typeof onExecutionReceipt !== 'function') return true;
  try {
    onExecutionReceipt(receipt);
    return true;
  } catch {
    return false;
  }
}

function makeReceipt(batch, attempts, status) {
  return Object.freeze({
    batchId: batch.id,
    recordIds: Object.freeze([...batch.recordIds]),
    promptSha256: batch.promptSha256,
    attempts: Object.freeze(attempts.map(attempt => Object.freeze(attempt))),
    status,
  });
}

export async function runBatchedReview({
  context,
  batches = [],
  evidence = [],
  prNumber,
  limits,
  invokeBatch,
  writeResult,
  onExecutionReceipt,
  onRateLimitExhausted,
  timeoutRecovery = false,
  onRecoveryReceipt,
  onBatchDiagnostic,
  reviewAbortSignal,
  beforeBatch,
} = {}) {
  const paths = reviewablePaths(context);
  if (paths === null) {
    const result = failure('BATCH_PLAN_INVALID');
    if (typeof writeResult === 'function') await writeResult(result);
    return result;
  }
  if (typeof invokeBatch !== 'function') {
    const result = failure('BATCH_INVOKER_REQUIRED');
    if (typeof writeResult === 'function') await writeResult(result);
    return result;
  }
  if (!Array.isArray(batches) || batches.length > MAX_BATCHES ||
    !validateBatchPlan({ context, batches, evidence, prNumber, limits }).complete) {
    const result = failure('BATCH_PLAN_INVALID');
    if (typeof writeResult === 'function') await writeResult(result);
    return result;
  }
  if (paths.length === 0) {
    const result = { status: 'skipped', coverage: 0, findings: [], message: 'REVIEW_SKIPPED_NO_REVIEWABLE_FILES' };
    if (typeof writeResult === 'function') await writeResult(result);
    return result;
  }

  const results = [];
  let receiptWriteFailed = false;
  let stoppedAtRateLimit = false;
  let stoppedAtTimeout = false;
  let recoveryUsed = false;
  let executionIndex = 0;
  // Recovery is opt-in at the API boundary and requires a separate receipt
  // sink. One retry group per run, at most three smaller children, no recursion.
  const recoveryEnabled = timeoutRecovery === true && typeof onRecoveryReceipt === 'function';

  const stopAtRateLimit = remainingBatches => {
    if (stoppedAtRateLimit) return;
    stoppedAtRateLimit = true;
    if (typeof onRateLimitExhausted === 'function') {
      try { onRateLimitExhausted({ remainingBatches }); } catch {}
    }
  };

  async function execute(batch, parentIndex, kind) {
    const index = executionIndex++;
    const startedAt = Date.now();
    const attempts = [];
    const attemptIndexes = new Set();
    let invalidAttemptReceipt = false;
    const recordAttempt = event => {
      if (
        !event ||
        !Number.isSafeInteger(event.attemptIndex) ||
        event.attemptIndex <= 0 ||
        attemptIndexes.has(event.attemptIndex) ||
        typeof event.modelId !== 'string' ||
        event.modelId.length === 0 ||
        event.modelId.length > 128 ||
        !ATTEMPT_STATUSES.has(event.status)
      ) {
        invalidAttemptReceipt = true;
        return;
      }
      attemptIndexes.add(event.attemptIndex);
      attempts.push({
        attemptIndex: event.attemptIndex,
        modelId: event.modelId,
        status: event.status,
      });
    };

    let result;
    try {
      result = await invokeBatch(batch, index, Object.freeze({ recordAttempt }));
      if (!result || typeof result !== 'object') throw new Error('BATCH_RESULT_INVALID');
    } catch {
      result = failure('BATCH_EXECUTION_FAILED');
    }
    attempts.sort((left, right) => left.attemptIndex - right.attemptIndex);
    const attemptSucceeded = attempts.length > 0 &&
      attempts.at(-1).status === 'success' &&
      !invalidAttemptReceipt;
    const batchSucceeded = result.status === 'success' &&
      result.coverage === 1 &&
      Array.isArray(result.findings) &&
      typeof result.message === 'string' &&
      attemptSucceeded;
    const receipt = makeReceipt(batch, attempts, batchSucceeded ? 'success' : 'failed');
    const timedOut = result.status === 'failed' && isReviewTimeout(result) &&
      !invalidAttemptReceipt && attempts.length > 0 && attempts.at(-1).status === 'failed' &&
      attempts.every(attempt => attempt.status !== 'denied');
    if (typeof onBatchDiagnostic === 'function') {
      try {
        onBatchDiagnostic(Object.freeze({
          index: index + 1, parentIndex: parentIndex + 1, kind, promptBytes: batch.promptBytes,
          elapsedMs: Math.max(0, Date.now() - startedAt), status: receipt.status, timedOut,
        }));
      } catch {}
    }
    return {
      receipt,
      timedOut,
      rateLimited: isRateLimitExhausted(result),
      result: {
        ...result,
        files: [...batch.files],
        diffPresent: true,
        ...(invalidAttemptReceipt ? { status: 'failed', coverage: 0, findings: [], message: 'BATCH_RECEIPT_INVALID' } : {}),
        ...(!attemptSucceeded && result.status === 'success'
          ? { status: 'failed', coverage: 0, findings: [], message: 'BATCH_RECEIPT_MISSING' }
          : {}),
      },
    };
  }

  // Await the trusted boundary check before each original or recovery batch.
  // An abort stays latched even if the PR later returns to its old SHA.
  const canExecute = async () => {
    if (reviewAbortSignal?.aborted) return false;
    if (typeof beforeBatch !== 'function') return true;
    try { return await beforeBatch() === true && !reviewAbortSignal?.aborted; }
    catch { return false; }
  };
  let headCheckStopped = false;
  for (let parentIndex = 0; parentIndex < batches.length; parentIndex += 1) {
    const batch = batches[parentIndex];
    const remainingBatches = batches.length - parentIndex - 1;
    if (!stoppedAtRateLimit && !stoppedAtTimeout && !headCheckStopped && !await canExecute()) headCheckStopped = true;
    if (stoppedAtRateLimit || stoppedAtTimeout || headCheckStopped || reviewAbortSignal?.aborted) {
      const receipt = makeReceipt(batch, [], 'unexecuted');
      receiptWriteFailed = !reportReceipt(receipt, onExecutionReceipt) || receiptWriteFailed;
      results.push({ ...failure('BATCH_NOT_EXECUTED'), files: [...batch.files], diffPresent: true });
      continue;
    }

    const primary = await execute(batch, parentIndex, 'original');
    // An original failed receipt is never rewritten to claim it succeeded.
    receiptWriteFailed = !reportReceipt(primary.receipt, onExecutionReceipt) || receiptWriteFailed;
    let effective = primary.result;
    if (reviewAbortSignal?.aborted) {
      headCheckStopped = true;
    } else if (primary.rateLimited) {
      stopAtRateLimit(remainingBatches);
    } else if (recoveryEnabled && primary.timedOut) {
      const children = !recoveryUsed && !receiptWriteFailed
        ? splitTimedOutReviewBatch({ context, batch, evidence, limits, prNumber }) : null;
      if (children && executionIndex + children.length + remainingBatches <= MAX_BATCHES) {
        recoveryUsed = true;
        const recovered = [];
        for (const child of children) {
          if (!await canExecute()) { headCheckStopped = true; break; }
          const execution = await execute(child, parentIndex, 'recovery');
          const saved = reportReceipt(Object.freeze({ parentBatchId: batch.id, receipt: execution.receipt }), onRecoveryReceipt);
          receiptWriteFailed = !saved || receiptWriteFailed;
          recovered.push(execution.result);
          if (execution.rateLimited) stopAtRateLimit(remainingBatches);
          if (!saved || reviewAbortSignal?.aborted || execution.rateLimited || execution.receipt.status !== 'success') break;
        }
        if (recovered.length === children.length && !receiptWriteFailed && !stoppedAtRateLimit) {
          const mergedChildren = mergeBatchResults({ results: recovered, expectedPaths: batch.files });
          if (mergedChildren.status === 'success' && mergedChildren.coverage === 1) {
            effective = { ...mergedChildren, files: [...batch.files], diffPresent: true };
          }
        }
      }
      // No recursive retries and no further spending on a review that cannot
      // publish complete coverage. Preserve failed/unexecuted evidence.
      if (effective.status !== 'success') stoppedAtTimeout = true;
    }
    results.push(effective);
  }

  const merged = mergeBatchResults({ results, expectedPaths: paths });
  const complete = !reviewAbortSignal?.aborted && !headCheckStopped && !receiptWriteFailed &&
    results.length === batches.length &&
    merged.status === 'success' &&
    results.every((result, index) =>
      result.status === 'success' &&
      batches[index] &&
      Array.isArray(result.files) &&
      result.files.length === batches[index].files.length &&
      result.files.every((path, fileIndex) => path === batches[index].files[fileIndex]));
  const finalResult = complete ? merged : failure(reviewStopCode(reviewAbortSignal) ??
    (headCheckStopped ? 'HEAD_VALIDATION_FAILED' : 'BATCH_REVIEW_INCOMPLETE'));
  if (typeof writeResult === 'function') await writeResult(finalResult);
  return finalResult;
}
