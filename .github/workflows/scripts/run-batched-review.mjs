import { validateBatchPlan } from './ocr-review-context-compiler.mjs';
import { mergeBatchResults } from './ocr-review-batches.mjs';
import { isRateLimitExhausted } from './ocr-rate-limit-signal.mjs';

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
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    if (stoppedAtRateLimit) {
      const receipt = makeReceipt(batch, [], 'unexecuted');
      receiptWriteFailed = !reportReceipt(receipt, onExecutionReceipt) || receiptWriteFailed;
      results.push({
        status: 'failed',
        coverage: 0,
        findings: [],
        message: 'BATCH_NOT_EXECUTED',
        files: [...batch.files],
        diffPresent: true,
      });
      continue;
    }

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
    receiptWriteFailed = !reportReceipt(receipt, onExecutionReceipt) || receiptWriteFailed;
    results.push({
      ...result,
      files: [...batch.files],
      diffPresent: true,
      ...(invalidAttemptReceipt ? { status: 'failed', coverage: 0, findings: [], message: 'BATCH_RECEIPT_INVALID' } : {}),
      ...(!attemptSucceeded && result.status === 'success'
        ? { status: 'failed', coverage: 0, findings: [], message: 'BATCH_RECEIPT_MISSING' }
        : {}),
    });
    if (isRateLimitExhausted(result)) {
      stoppedAtRateLimit = true;
      const remainingBatches = batches.length - index - 1;
      if (typeof onRateLimitExhausted === 'function') {
        try { onRateLimitExhausted({ remainingBatches }); } catch {}
      }
    }
  }

  const merged = mergeBatchResults({ results, expectedPaths: paths });
  const complete = !receiptWriteFailed &&
    results.length === batches.length &&
    merged.status === 'success' &&
    results.every((result, index) =>
      result.status === 'success' &&
      batches[index] &&
      Array.isArray(result.files) &&
      result.files.length === batches[index].files.length &&
      result.files.every((path, fileIndex) => path === batches[index].files[fileIndex]));
  const finalResult = complete ? merged : failure('BATCH_REVIEW_INCOMPLETE');
  if (typeof writeResult === 'function') await writeResult(finalResult);
  return finalResult;
}
