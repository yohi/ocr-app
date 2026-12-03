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

async function runRateLimitedBatches({ batchCount, exhaustedBatchIndex, onRateLimitExhausted } = {}) {
  const batches = Array.from({ length: batchCount }, (_, index) => ({
    files: [`file-${index}.mjs`], diff: `diff-${index}`, diffPresent: true,
  }));
  const invoked = [];
  const writes = [];
  const result = await runBatchedReview({
    context: { reviewable_files: batches.map(batch => ({ path: batch.files[0] })), diff: '' },
    batches,
    evidenceByBatch: batches.map(() => ''),
    invokeBatch: async batch => {
      invoked.push(batch.index);
      const review = batch.index === exhaustedBatchIndex
        ? { status: 'failed', coverage: 0, findings: [], message: 'REVIEW_EXECUTION_FAILED' }
        : { status: 'success', coverage: 1, findings: [], message: '' };
      return batch.index === exhaustedBatchIndex ? markRateLimitExhausted(review) : review;
    },
    onRateLimitExhausted,
    writeResult: value => { writes.push(value); },
  });
  return { result, invoked, writes };
}

test('rate-limit exhaustion reports whether unstarted batches were stopped', async t => {
  for (const scenario of [
    { name: 'first batch with later batches', batchCount: 3, exhaustedBatchIndex: 0, remainingBatches: 2, invokedCount: 1, coverage: 0 },
    { name: 'intermediate batch with later batches', batchCount: 4, exhaustedBatchIndex: 2, remainingBatches: 1, invokedCount: 3, coverage: 0.5 },
    { name: 'single batch', batchCount: 1, exhaustedBatchIndex: 0, remainingBatches: 0, invokedCount: 1, coverage: 0 },
    { name: 'final batch', batchCount: 3, exhaustedBatchIndex: 2, remainingBatches: 0, invokedCount: 3, coverage: 2 / 3 },
  ]) {
    await t.test(scenario.name, async () => {
      const notifications = [];
      const { result, invoked, writes } = await runRateLimitedBatches({
        ...scenario,
        onRateLimitExhausted: details => { notifications.push(details); },
      });
      assert.equal(invoked.length, scenario.invokedCount);
      assert.deepEqual(invoked, Array.from({ length: scenario.invokedCount }, (_, index) => index));
      assert.deepEqual(notifications, [{ remainingBatches: scenario.remainingBatches }]);
      assert.equal(result.status, 'failed');
      assert.equal(result.coverage, scenario.coverage);
      assert.equal(result.message, 'BATCH_REVIEW_INCOMPLETE');
      assert.equal(writes.length, 1);
      assert.strictEqual(writes[0], result);
    });
  }
});

test('a throwing rate-limit notification cannot resume batching or duplicate the merged write', async () => {
  let notifications = 0;
  const { result, invoked, writes } = await runRateLimitedBatches({
    batchCount: 3,
    exhaustedBatchIndex: 0,
    onRateLimitExhausted: () => {
      notifications += 1;
      throw new Error('diagnostic failure');
    },
  });
  assert.deepEqual(invoked, [0]);
  assert.equal(notifications, 1);
  assert.deepEqual(result.findings, []);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'BATCH_REVIEW_INCOMPLETE');
  assert.equal(writes.length, 1);
  assert.strictEqual(writes[0], result);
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
