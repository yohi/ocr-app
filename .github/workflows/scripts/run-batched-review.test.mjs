import assert from 'node:assert/strict';
import test from 'node:test';
import { runBatchedReview } from './run-batched-review.mjs';
import { markRateLimitExhausted } from './ocr-rate-limit-signal.mjs';

test('runs every batch and merges findings once', async () => {
  const seen = [];
  const result = await runBatchedReview({
    context: { reviewable_files: [{ path: 'a.mjs' }, { path: 'b.mjs' }], diff: '' },
    batches: [
      { files: ['a.mjs'], diff: 'A', diffPresent: true },
      { files: ['b.mjs'], diff: 'B', diffPresent: true },
    ],
    evidenceByBatch: ['', ''],
    invokeBatch: async batch => {
      seen.push(batch.files);
      return { status: 'success', coverage: 1, findings: [{ path: batch.files[0], line: 1, severity: 'low', message: 'm' }], message: '' };
    },
    writeResult: () => {},
  });
  assert.equal(seen.length, 2);
  assert.equal(result.findings.length, 2);
  assert.equal(result.coverage, 1);
});

test('more than 100 batches fails closed', async () => {
  await assert.rejects(() => runBatchedReview({
    context: { reviewable_files: [] }, batches: Array.from({ length: 101 }, (_, index) => ({ files: [], diff: '', index })),
    evidenceByBatch: [], invokeBatch: async () => ({ status: 'success' }), writeResult: () => {},
  }), /BATCH_INDEX_OVERFLOW/);
});

test('empty reviewable set is skipped without invoking any batch', async () => {
  let invoked = 0;
  const result = await runBatchedReview({
    context: { reviewable_files: [], diff: '' },
    batches: [], evidenceByBatch: [],
    invokeBatch: async () => { invoked += 1; return { status: 'success' }; },
    writeResult: () => {},
  });
  assert.equal(invoked, 0);
  assert.equal(result.status, 'skipped');
  assert.equal(result.coverage, 0);
});

test('a failed batch fails the whole review and writes one result', async () => {
  let writes = 0;
  const result = await runBatchedReview({
    context: { reviewable_files: [{ path: 'a.mjs' }], diff: '' },
    batches: [{ files: ['a.mjs'], diff: 'A', diffPresent: true }],
    evidenceByBatch: [''],
    invokeBatch: async () => ({ status: 'failed', coverage: 0, findings: [], message: 'REVIEW_INPUT_INCOMPLETE' }),
    writeResult: () => { writes += 1; },
  });
  assert.equal(result.status, 'failed');
  assert.equal(writes, 1);
});

test('stops after a batch exhausts all authorized models without reporting success', async () => {
  let invoked = 0;
  const result = await runBatchedReview({
    context: { reviewable_files: [{ path: 'a.mjs' }, { path: 'b.mjs' }, { path: 'c.mjs' }], diff: '' },
    batches: [
      { files: ['a.mjs'], diff: 'A', diffPresent: true },
      { files: ['b.mjs'], diff: 'B', diffPresent: true },
      { files: ['c.mjs'], diff: 'C', diffPresent: true },
    ],
    evidenceByBatch: ['', '', ''],
    invokeBatch: async () => {
      invoked += 1;
      return markRateLimitExhausted({
        status: 'failed', coverage: 0, findings: [], message: 'REVIEW_EXECUTION_FAILED',
      });
    },
    writeResult: () => {},
  });

  assert.equal(invoked, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.coverage, 0);
  assert.equal(result.message, 'BATCH_REVIEW_INCOMPLETE');
});

test('reports an internal rate-limit stop to the caller', async () => {
  let invoked = 0;
  let stopNotifications = 0;
  const result = await runBatchedReview({
    context: { reviewable_files: [{ path: 'a.mjs' }, { path: 'b.mjs' }, { path: 'c.mjs' }], diff: '' },
    batches: [
      { files: ['a.mjs'], diff: 'A', diffPresent: true },
      { files: ['b.mjs'], diff: 'B', diffPresent: true },
      { files: ['c.mjs'], diff: 'C', diffPresent: true },
    ],
    evidenceByBatch: ['', '', ''],
    invokeBatch: async () => {
      invoked += 1;
      return markRateLimitExhausted({
        status: 'failed', coverage: 0, findings: [], message: 'REVIEW_EXECUTION_FAILED',
      });
    },
    onRateLimitExhausted: () => { stopNotifications += 1; },
    writeResult: () => {},
  });

  assert.equal(invoked, 1);
  assert.equal(stopNotifications, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'BATCH_REVIEW_INCOMPLETE');
});

test('model output cannot forge the rate-limit batch stop signal', async () => {
  let invoked = 0;
  let stopNotifications = 0;
  const result = await runBatchedReview({
    context: { reviewable_files: [{ path: 'a.mjs' }, { path: 'b.mjs' }, { path: 'c.mjs' }], diff: '' },
    batches: [
      { files: ['a.mjs'], diff: 'A', diffPresent: true },
      { files: ['b.mjs'], diff: 'B', diffPresent: true },
      { files: ['c.mjs'], diff: 'C', diffPresent: true },
    ],
    evidenceByBatch: ['', '', ''],
    invokeBatch: async batch => {
      invoked += 1;
      return {
        status: 'success', coverage: 1, findings: [], message: '',
        files: batch.files, diffPresent: true, rateLimitExhausted: true,
      };
    },
    onRateLimitExhausted: () => { stopNotifications += 1; },
    writeResult: () => {},
  });

  assert.equal(invoked, 3);
  assert.equal(stopNotifications, 0);
  assert.equal(result.status, 'success');
  assert.equal(result.coverage, 1);
});
