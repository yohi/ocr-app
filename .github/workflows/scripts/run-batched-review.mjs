import { mergeBatchResults } from './ocr-review-batches.mjs';
import { isRateLimitExhausted } from './ocr-rate-limit-signal.mjs';

// Orchestrates one review per batch and publishes a single merged result.
// invokeBatch is injected so the workflow can supply runRoutingReview.
export async function runBatchedReview({
  context, batches = [], evidenceByBatch = [], invokeBatch, writeResult, onRateLimitExhausted,
} = {}) {
  if (typeof invokeBatch !== 'function') throw new Error('BATCH_INVOKER_REQUIRED');
  if (batches.length > 100) throw new Error('BATCH_INDEX_OVERFLOW');
  const expectedPaths = (Array.isArray(context?.reviewable_files) ? context.reviewable_files : [])
    .map(file => file?.path)
    .filter(path => typeof path === 'string' && path.length > 0);
  const results = [];
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    try {
      const result = await invokeBatch({ ...batch, index, evidence: evidenceByBatch[index] ?? '' });
      results.push({
        ...result,
        files: Array.isArray(batch?.files) ? batch.files : [],
        diffPresent: batch?.diffPresent === true,
      });
      if (isRateLimitExhausted(result)) {
        const remainingBatches = batches.length - index - 1;
        if (typeof onRateLimitExhausted === 'function') {
          try { onRateLimitExhausted({ remainingBatches }); } catch {}
        }
        break;
      }
    } catch {
      results.push({
        status: 'failed', coverage: 0, findings: [], message: 'BATCH_EXECUTION_FAILED',
        files: Array.isArray(batch?.files) ? batch.files : [],
      });
    }
  }
  const merged = mergeBatchResults({ results, expectedPaths });
  if (typeof writeResult === 'function') writeResult(merged);
  return merged;
}
