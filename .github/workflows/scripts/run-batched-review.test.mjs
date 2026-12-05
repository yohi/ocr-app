import assert from 'node:assert/strict';
import test from 'node:test';
import { extractChangeRecords } from './ocr-diff-files.mjs';
import { OFFLINE_SYNTHETIC_EVIDENCE } from './ocr-review-evidence.mjs';
import {
  compileOfflineReviewBatches,
  compileReviewBatches,
} from './ocr-review-context-compiler.mjs';
import { runBatchedReview } from './run-batched-review.mjs';
import { markRateLimitExhausted } from './ocr-rate-limit-signal.mjs';

const TEST_SNAPSHOTS = {
  baseTipSha: 'd'.repeat(40),
  mergeBaseSha: 'b'.repeat(40),
  headSha: 'a'.repeat(40),
};

function compiledFixture(paths = ['src/a.js', 'src/b.js']) {
  const diffs = paths.map((path, index) => [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    `-old-${index + 1}`,
    `+new-${index + 1}`,
  ].join('\n'));
  const diff = diffs.join('\n');
  const files = paths.map(path => ({ path, status: 'modified' }));
  const rules = { schema_version: '1', groups: [] };
  const context = {
    internalContext: {
      snapshots: TEST_SNAPSHOTS,
      verifiedSelection: { complete: true, reviewableFiles: files, excludedFiles: [] },
      rules,
      records: extractChangeRecords({ diff, snapshots: TEST_SNAPSHOTS }).records,
      fallbackDiff: diff,
      privateDiagnostic: 'never serialize this',
    },
    legacyContext: {
      base_ref: 'main',
      commit_sha: TEST_SNAPSHOTS.headSha,
      reviewable_files: files,
      excluded_files: [],
      rules,
      diff,
    },
  };
  const compiled = compileReviewBatches({
    context,
    evidence: [],
    limits: { maxFilesPerBatch: 1 },
    prNumber: 123,
  });
  assert.equal(compiled.coverage.complete, true);
  return { context, batches: compiled.batches };
}

test('runs every compiled batch and merges findings once', async () => {
  const { context, batches } = compiledFixture();
  const seen = [];
  const result = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch: async (batch, _index, { recordAttempt }) => {
      seen.push(batch.files);
      recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: 'success' });
      return { status: 'success', coverage: 1, findings: [{ path: batch.files[0], line: 1, severity: 'low', message: 'm' }], message: '' };
    },
  });
  assert.equal(seen.length, batches.length);
  assert.equal(result.findings.length, 2);
  assert.equal(result.coverage, 1);
});

test('more than 100 planned batches fails closed without invoking an adapter', async () => {
  const { context, batches } = compiledFixture(['src/only.js']);
  let invoked = false;
  const result = await runBatchedReview({
    context, batches: Array.from({ length: 101 }, () => batches[0]), prNumber: 123,
    invokeBatch: async () => { invoked = true; return { status: 'success' }; },
  });
  assert.equal(invoked, false);
  assert.equal(result.status, 'failed');
});

test('a batch above the configured diff limit fails before invoking an adapter', async () => {
  const { context, batches } = compiledFixture(['src/only.js']);
  let invoked = false;
  const result = await runBatchedReview({
    context,
    batches,
    prNumber: 123,
    limits: {
      maxDiffChars: batches[0].diff.length - 1,
      maxFilesPerBatch: 1,
    },
    invokeBatch: async () => {
      invoked = true;
      return { status: 'success', coverage: 1, findings: [], message: '' };
    },
  });

  assert.equal(invoked, false);
  assert.equal(result.status, 'failed');
});

test('empty reviewable set is skipped without invoking any batch', async () => {
  const { context, batches } = compiledFixture([]);
  let invoked = 0;
  const result = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch: async () => { invoked += 1; return { status: 'success' }; },
  });
  assert.equal(invoked, 0);
  assert.equal(result.status, 'skipped');
  assert.equal(result.coverage, 0);
});

test('a failed batch fails the whole review and writes one result', async () => {
  const { context, batches } = compiledFixture(['src/only.js']);
  let writes = 0;
  const result = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch: async () => ({ status: 'failed', coverage: 0, findings: [], message: 'REVIEW_INPUT_INCOMPLETE' }),
    writeResult: async () => { writes += 1; },
  });
  assert.equal(result.status, 'failed');
  assert.equal(writes, 1);
});

async function runRateLimitedBatches({ batchCount, exhaustedBatchIndex, onRateLimitExhausted } = {}) {
  const paths = Array.from({ length: batchCount }, (_, index) => `file-${index}.mjs`);
  const { context, batches } = compiledFixture(paths);
  const invoked = [];
  const receipts = [];
  const notifications = [];
  const writes = [];
  const result = await runBatchedReview({
    context,
    batches,
    prNumber: 123,
    invokeBatch: async (_batch, index, { recordAttempt }) => {
      invoked.push(index);
      const rateLimited = index === exhaustedBatchIndex;
      recordAttempt({
        attemptIndex: 1,
        modelId: 'offline-mock',
        status: rateLimited ? 'failed' : 'success',
      });
      const review = rateLimited
        ? { status: 'failed', coverage: 0, findings: [], message: 'REVIEW_EXECUTION_FAILED' }
        : { status: 'success', coverage: 1, findings: [], message: '' };
      return rateLimited ? markRateLimitExhausted(review) : review;
    },
    onRateLimitExhausted: details => {
      notifications.push(details);
      onRateLimitExhausted?.(details);
    },
    onExecutionReceipt: receipt => receipts.push(receipt),
    writeResult: value => { writes.push(value); },
  });
  return { result, invoked, receipts, notifications, writes };
}

test('rate-limit exhaustion reports skipped batches and keeps the review incomplete', async t => {
  for (const scenario of [
    { name: 'first batch', batchCount: 3, exhaustedBatchIndex: 0, remainingBatches: 2 },
    { name: 'intermediate batch', batchCount: 4, exhaustedBatchIndex: 2, remainingBatches: 1 },
    { name: 'single batch', batchCount: 1, exhaustedBatchIndex: 0, remainingBatches: 0 },
    { name: 'final batch', batchCount: 3, exhaustedBatchIndex: 2, remainingBatches: 0 },
  ]) {
    await t.test(scenario.name, async () => {
      const { result, invoked, receipts, notifications, writes } = await runRateLimitedBatches(scenario);
      assert.deepEqual(invoked, Array.from(
        { length: scenario.exhaustedBatchIndex + 1 },
        (_, index) => index,
      ));
      assert.deepEqual(notifications, [{ remainingBatches: scenario.remainingBatches }]);
      assert.deepEqual(receipts.map(receipt => receipt.status), [
        ...Array.from({ length: scenario.exhaustedBatchIndex }, () => 'success'),
        'failed',
        ...Array.from({ length: scenario.remainingBatches }, () => 'unexecuted'),
      ]);
      assert.equal(result.status, 'failed');
      assert.equal(result.coverage, 0);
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
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'BATCH_REVIEW_INCOMPLETE');
  assert.equal(writes.length, 1);
  assert.strictEqual(writes[0], result);
});

test('model output cannot forge the rate-limit batch stop signal', async () => {
  let invoked = 0;
  let stopNotifications = 0;
  const { context, batches } = compiledFixture(['src/a.js', 'src/b.js', 'src/c.js']);
  const result = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch: async (batch, _index, { recordAttempt }) => {
      invoked += 1;
      recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: 'success' });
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

test('executes only each immutable compiled prompt and binds trusted receipts to its batch', async () => {
  const { context, batches } = compiledFixture();
  const seen = [];
  const receipts = [];
  const result = await runBatchedReview({
    context,
    batches,
    prNumber: 123,
    invokeBatch: async (batch, index, { recordAttempt }) => {
      seen.push({ batch, index });
      recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: 'success' });
      return {
        status: 'success',
        coverage: 1,
        schema_version: '1.0',
        findings: [],
        message: '',
      };
    },
    onExecutionReceipt: receipt => receipts.push(receipt),
  });

  assert.equal(result.status, 'success');
  assert.equal(result.coverage, 1);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].batch, batches[0]);
  assert.equal(seen[0].index, 0);
  assert.match(batches[0].prompt, /src\/a\.js/);
  assert.doesNotMatch(batches[0].prompt, /src\/b\.js|new-2|never serialize this/);
  assert.match(batches[1].prompt, /src\/b\.js/);
  assert.doesNotMatch(batches[1].prompt, /src\/a\.js|new-1|never serialize this/);
  assert.deepEqual(receipts.map(receipt => ({
    batchId: receipt.batchId,
    recordIds: receipt.recordIds,
    promptSha256: receipt.promptSha256,
    status: receipt.status,
    attempts: receipt.attempts,
  })), batches.map(batch => ({
    batchId: batch.id,
    recordIds: batch.recordIds,
    promptSha256: batch.promptSha256,
    status: 'success',
    attempts: [{ attemptIndex: 1, modelId: 'offline-mock', status: 'success' }],
  })));
});

test('rejects offline synthetic evidence before invoking a batch adapter', async () => {
  const { context } = compiledFixture(['src/mock-handler.js']);
  const input = {
    context,
    evidence: OFFLINE_SYNTHETIC_EVIDENCE,
    limits: { maxFilesPerBatch: 1 },
    prNumber: 123,
  };
  const offlinePlan = compileOfflineReviewBatches(input);
  let invoked = false;
  const result = await runBatchedReview({
    context,
    batches: offlinePlan.batches,
    evidence: OFFLINE_SYNTHETIC_EVIDENCE,
    prNumber: 123,
    invokeBatch: async () => {
      invoked = true;
      return { status: 'success', coverage: 1, findings: [], message: '' };
    },
  });

  assert.equal(invoked, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'BATCH_PLAN_INVALID');
});

test('rejects a changed prompt plan before invoking any model adapter', async () => {
  const { context, batches } = compiledFixture();
  let invoked = false;
  const result = await runBatchedReview({
    context,
    batches: [{ ...batches[0], prompt: `${batches[0].prompt} unverified` }, batches[1]],
    prNumber: 123,
    invokeBatch: async () => {
      invoked = true;
      return { status: 'success', coverage: 1, findings: [], message: '' };
    },
  });

  assert.equal(invoked, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.coverage, 0);
});

test('rejects an evidence plan when the raw evidence supplied at execution no longer matches', async () => {
  const { context } = compiledFixture(['src/only.js']);
  const changedDiff = context.internalContext.fallbackDiff.replace('+new-1', '+changed()');
  context.internalContext.fallbackDiff = changedDiff;
  context.internalContext.records = extractChangeRecords({
    diff: changedDiff,
    snapshots: TEST_SNAPSHOTS,
  }).records;
  context.legacyContext.diff = changedDiff;
  const evidence = [{
    provider: 'codegraph',
    providerVersion: '1.6.7',
    snapshot: { side: 'head', commitSha: TEST_SNAPSHOTS.headSha },
    kind: 'symbol',
    location: { path: 'src/only.js', startLine: 1, endLine: 1 },
    symbol: { name: 'changed', qualifiedName: 'changed', kind: 'function', id: 'function:changed' },
    role: 'changed',
    relations: [],
    certainty: 'observed',
    source: { mode: '100644', blobId: 'c'.repeat(40) },
  }];
  context.legacyContext.symbols = [{
    path: 'src/only.js',
    startLine: 1,
    endLine: 1,
    name: 'changed',
  }];
  const compiled = compileReviewBatches({
    context,
    evidence,
    prNumber: 123,
  });
  let invoked = false;
  const result = await runBatchedReview({
    context,
    batches: compiled.batches,
    evidence: [],
    prNumber: 123,
    invokeBatch: async () => {
      invoked = true;
      return { status: 'success', coverage: 1, findings: [], message: '' };
    },
  });

  assert.equal(invoked, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'BATCH_PLAN_INVALID');
});

test('a verified empty selection skips while a plan with no batch receipt cannot succeed', async () => {
  const empty = compiledFixture([]);
  let invoked = false;
  const skipped = await runBatchedReview({
    context: empty.context,
    batches: empty.batches,
    prNumber: 123,
    invokeBatch: async () => {
      invoked = true;
      return { status: 'success', coverage: 1, findings: [], message: '' };
    },
  });
  assert.equal(invoked, false);
  assert.equal(skipped.status, 'skipped');

  const { context, batches } = compiledFixture(['src/only.js']);
  const failed = await runBatchedReview({
    context,
    batches,
    prNumber: 123,
    invokeBatch: async () => ({
      status: 'success', coverage: 1, schema_version: '1.0', findings: [], message: '',
    }),
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.coverage, 0);
});
