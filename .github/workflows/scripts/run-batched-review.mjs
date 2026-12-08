import { validateBatchPlan, splitTimedOutReviewBatch } from './ocr-review-context-compiler.mjs';
import { mergeBatchResults } from './ocr-review-batches.mjs';
import { isRateLimitExhausted } from './ocr-rate-limit-signal.mjs';
import { isReviewTimeout } from './ocr-review-timeout-signal.mjs';
import { reviewStopCode } from './review-head-guard.mjs';

const MAX_BATCHES = 100;
export function resolveReviewConcurrency(env = process.env) {
  return /^[1-3]$/.test(env?.OCR_REVIEW_CONCURRENCY ?? '') ? Number(env.OCR_REVIEW_CONCURRENCY) : 1;
}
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
  isExecutionStopped = () => false,
  concurrency = 1,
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

  const results = new Array(batches.length);
  const workerCount = Number.isSafeInteger(concurrency) && concurrency >= 1 && concurrency <= 3 ? concurrency : 1;
  const startedParents = new Set();
  let receiptWriteFailed = false;
  let stoppedAtRateLimit = false;
  let stoppedAtTimeout = false;
  let recoveryGroupsUsed = 0;
  let reservedRecoveryChildren = 0;
  let executionIndex = 0;
  // Recovery is opt-in at the API boundary and requires a separate receipt
  // sink. One group per effective worker across the run (max three), with
  // at most three smaller children per parent and no recursion. Sequential
  // execution retains its original one-group limit. Reservations are not refunded.
  const recoveryEnabled = timeoutRecovery === true && typeof onRecoveryReceipt === 'function';

  const stopAtRateLimit = remainingBatches => {
    if (stoppedAtRateLimit) return;
    stoppedAtRateLimit = true;
    if (typeof onRateLimitExhausted === 'function') {
      try { onRateLimitExhausted({ remainingBatches }); } catch {}
    }
  };

  async function execute(batch, parentIndex, kind, workerIndex) {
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
      result = await invokeBatch(batch, index, Object.freeze({ recordAttempt, workerIndex }));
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
          index: index + 1, parentIndex: parentIndex + 1, workerIndex: workerIndex + 1, kind, promptBytes: batch.promptBytes,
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
  let nextParent = 0;
  const executionInvalidated = () => headCheckStopped || reviewAbortSignal?.aborted || isExecutionStopped();
  const stopped = () => stoppedAtRateLimit || stoppedAtTimeout || executionInvalidated();
  const remaining = () => batches.length - startedParents.size;

  async function worker(workerIndex) {
    while (!stopped() && nextParent < batches.length) {
      const parentIndex = nextParent++;
      const batch = batches[parentIndex];
      if (!await canExecute()) { headCheckStopped = true; return; }
      if (stopped()) return;
      startedParents.add(parentIndex);
      const primary = await execute(batch, parentIndex, 'original', workerIndex);
      receiptWriteFailed = !reportReceipt(primary.receipt, onExecutionReceipt) || receiptWriteFailed;
      let effective = primary.result;
      if (reviewAbortSignal?.aborted) {
        headCheckStopped = true;
      } else if (primary.rateLimited) {
        stopAtRateLimit(remaining());
      } else if (recoveryEnabled && primary.timedOut && !stopped()) {
        const children = recoveryGroupsUsed < workerCount && !receiptWriteFailed
          ? splitTimedOutReviewBatch({ context, batch, evidence, limits, prNumber }) : null;
        if (children && batches.length + reservedRecoveryChildren + children.length <= MAX_BATCHES) {
          // No await between checking and reserving the entire group. All
          // workers share these counters, including groups still in flight.
          recoveryGroupsUsed++;
          reservedRecoveryChildren += children.length;
          const recovered = [];
          for (const child of children) {
            if (stopped()) break;
            if (!await canExecute()) { headCheckStopped = true; break; }
            if (stopped()) break;
            const execution = await execute(child, parentIndex, 'recovery', workerIndex);
            const saved = reportReceipt(Object.freeze({ parentBatchId: batch.id, receipt: execution.receipt }), onRecoveryReceipt);
            receiptWriteFailed = !saved || receiptWriteFailed;
            if (execution.rateLimited) stopAtRateLimit(remaining());
            if (!saved || execution.receipt.status !== 'success') break;
            recovered.push(execution.result);
          }
          // A soft stop forbids new work, but must not discard a fully
          // successful group that has already finished. Hard invalidation
          // and receipt failure still prevent consolidation and publication.
          if (recovered.length === children.length && !receiptWriteFailed && !executionInvalidated()) {
            const mergedChildren = mergeBatchResults({ results: recovered, expectedPaths: batch.files });
            if (mergedChildren.status === 'success' && mergedChildren.coverage === 1) {
              effective = { ...mergedChildren, files: [...batch.files], diffPresent: true };
            }
          }
        }
        if (effective.status !== 'success') stoppedAtTimeout = true;
      }
      results[parentIndex] = effective;
    }
  }
  // All started workers are joined before audit sealing or workspace cleanup.
  // A worker exception cannot leave a partially successful result.
  const workers = await Promise.allSettled(Array.from({ length: Math.min(workerCount, batches.length) },
    (_, workerIndex) => worker(workerIndex)));
  if (workers.some(value => value.status === 'rejected')) receiptWriteFailed = true;
  for (let parentIndex = 0; parentIndex < batches.length; parentIndex++) {
    if (results[parentIndex]) continue;
    const batch = batches[parentIndex];
    if (!startedParents.has(parentIndex)) {
      receiptWriteFailed = !reportReceipt(makeReceipt(batch, [], 'unexecuted'), onExecutionReceipt) || receiptWriteFailed;
    }
    results[parentIndex] = { ...failure('BATCH_NOT_EXECUTED'), files: [...batch.files], diffPresent: true };
  }

  const merged = mergeBatchResults({ results, expectedPaths: paths });
  const complete = !reviewAbortSignal?.aborted && !headCheckStopped && !receiptWriteFailed && !isExecutionStopped() &&
    results.length === batches.length &&
    merged.status === 'success' &&
    results.every((result, index) =>
      result.status === 'success' &&
      batches[index] &&
      Array.isArray(result.files) &&
      result.files.length === batches[index].files.length &&
      result.files.every((path, fileIndex) => path === batches[index].files[fileIndex]));
  const finalResult = complete ? merged : failure(reviewStopCode(reviewAbortSignal) ??
    (headCheckStopped ? 'HEAD_VALIDATION_FAILED' : isExecutionStopped() ? 'AUDIT_INCOMPLETE' : 'BATCH_REVIEW_INCOMPLETE'));
  if (typeof writeResult === 'function') await writeResult(finalResult);
  return finalResult;
}
