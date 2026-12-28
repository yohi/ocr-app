import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { extractChangeRecords } from './ocr-diff-files.mjs';
import { OFFLINE_SYNTHETIC_EVIDENCE } from './ocr-review-evidence.mjs';
import {
  compileOfflineReviewBatches,
  compileReviewBatches,
} from './ocr-review-context-compiler.mjs';
import { runBatchedReview } from './run-batched-review.mjs';
import { runHost } from './antigravity-host.mjs';
import { createParallelQuotaPoolState } from './review-quota-pools.mjs';
import { markRateLimitExhausted } from './ocr-rate-limit-signal.mjs';
import { markReviewTimeout } from './ocr-review-timeout-signal.mjs';

function childFor(output, { stderr = '', stderrChunks = [], exitCode = 0, delayMs = 0 } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    write: () => {},
    once: () => {},
    end: () => {},
  };
  child.kill = () => {
    child.emit('close', null, 'SIGTERM');
  };
  queueMicrotask(() => {
    setTimeout(() => {
      if (output !== undefined) child.stdout.emit('data', output);
      for (const chunk of stderrChunks) child.stderr.emit('data', chunk);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', exitCode, null);
    }, delayMs);
  });
  return child;
}

const TEST_SNAPSHOTS = {
  baseTipSha: 'd'.repeat(40),
  mergeBaseSha: 'b'.repeat(40),
  headSha: 'a'.repeat(40),
};

function compiledFixture(paths = ['src/a.js', 'src/b.js'], limits = { maxFilesPerBatch: 1 }) {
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
    limits,
    prNumber: 123,
  });
  assert.equal(compiled.coverage.complete, true);
  return { context, batches: compiled.batches };
}

function certifiedQuotaBatchFixture(batchCount) {
  const paths = Array.from({ length: batchCount }, (_, index) => `src/batch-${index}.js`);
  const { context, batches } = compiledFixture(paths);
  const attested = {
    executablePath: '/attested/agy',
    executableIdentity: { resolvedPath: '/attested/agy', binarySha256: 'a'.repeat(64) },
    targetRoot: '/tmp/trusted',
    readCliIdentity: () => ({ resolvedPath: '/attested/agy', binarySha256: 'a'.repeat(64) }),
  };
  const catalog = {
    schema_version: '1',
    catalog_version: '1.0.0',
    models: [
      { model_id: 'claude-opus-x', capability_tier: 'deep', certification_status: 'certified', allowed_fallbacks: ['claude-sonnet-x', 'gemini-neon-x'] },
      { model_id: 'claude-sonnet-x', capability_tier: 'deep', certification_status: 'certified', allowed_fallbacks: [] },
      { model_id: 'gemini-neon-x', capability_tier: 'deep', certification_status: 'certified', allowed_fallbacks: [] },
    ],
    strategies: { deep: { preferred_model_id: 'claude-opus-x' }, fast: { preferred_model_id: 'gemini-neon-x' } },
  };
  return { attested, batches, catalog, context };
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

test('parallel batches keep a transient Host retry local, audited, and quota-balanced', async () => {
  const { context, batches, catalog, attested } = certifiedQuotaBatchFixture(3);
  const basePoolState = createParallelQuotaPoolState({
    config: { schema_version: '1', pools: [{ pool_id: 'primary', models: ['claude-opus-x'] }] },
  });
  let acquired = 0;
  let released = 0;
  const quotaPoolState = {
    ...basePoolState,
    acquire: async (...args) => {
      acquired += 1;
      return basePoolState.acquire(...args);
    },
    release: (...args) => {
      released += 1;
      return basePoolState.release(...args);
    },
  };
  const invokeCounts = new Map();
  const spawnCounts = new Map();
  const receipts = [];
  const result = await runBatchedReview({
    context, batches, prNumber: 123, concurrency: 3,
    onExecutionReceipt: receipt => receipts.push(receipt),
    invokeBatch: (batch, _index, { recordAttempt }) => {
      invokeCounts.set(batch.id, (invokeCounts.get(batch.id) ?? 0) + 1);
      return runHost({
        prompt: batch.prompt, cwd: '/tmp/trusted', routingMode: 'enforce',
        model: 'claude-opus-x', fallbackModels: [], modelCatalog: catalog,
        ...attested, maxRetries: 1, retryDelayMs: 0, quotaPoolState,
        onAttemptEvent: () => {},
        onAttemptReceipt: recordAttempt,
        spawn: () => {
          const count = (spawnCounts.get(batch.id) ?? 0) + 1;
          spawnCounts.set(batch.id, count);
          const failed = batch === batches[1] && count === 1;
          return childFor(JSON.stringify(failed
            ? { schema_version: '1.0', mode: 'review', status: 'failed', coverage: 0, findings: [], message: 'no coverage' }
            : { schema_version: '1.0', mode: 'review', status: 'success', coverage: 1, findings: [], message: '' }), {
            stderr: failed
              ? 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http"}\n'
              : '',
          });
        },
      });
    },
  });

  assert.equal(result.status, 'success');
  assert.equal(result.coverage, 1);
  assert.deepEqual([...invokeCounts.values()], [1, 1, 1]);
  assert.deepEqual(batches.map(batch => spawnCounts.get(batch.id)), [1, 2, 1]);
  assert.deepEqual(receipts.map(receipt => receipt.status), ['success', 'success', 'success']);
  const retriedReceipt = receipts.find(receipt => receipt.attempts.length === 2);
  assert.deepEqual(retriedReceipt.attempts.map(attempt => attempt.status), ['failed', 'success']);
  assert.equal(acquired, 4);
  assert.equal(released, 4);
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

test('a retry ending in 429 preserves exhaustion and stops later batches', async () => {
  const { runHost } = await import('./antigravity-host.mjs');
  const { context, batches } = compiledFixture(['src/a.js', 'src/b.js']);
  const invoked = [];
  const spawns = [];
  const notifications = [];
  const receipts = [];
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';
  const result = await runBatchedReview({
    context,
    batches,
    prNumber: 123,
    invokeBatch: (batch, index, { recordAttempt }) => {
      invoked.push(index);
      let primaryAttempts = 0;
      return runHost({
        prompt: batch.prompt,
        cwd: '/tmp/trusted',
        env: { OCR_LLM_MODEL: 'primary', ANTIGRAVITY_FALLBACK_MODEL: 'fallback' },
        maxRetries: 1,
        retryDelayMs: 0,
        onAttemptReceipt: recordAttempt,
        spawn: (_command, args) => {
          const model = args[args.indexOf('--model') + 1];
          spawns.push(model);
          if (model === 'primary' && primaryAttempts++ === 0) {
            return childFor(JSON.stringify({ error: 'context canceled' }));
          }
          return childFor('', { stderr: rateLimit, exitCode: 3 });
        },
      });
    },
    onExecutionReceipt: receipt => receipts.push(receipt),
    onRateLimitExhausted: details => notifications.push(details),
    writeResult: () => {},
  });

  assert.deepEqual(invoked, [0]);
  assert.deepEqual(spawns, ['primary', 'primary', 'fallback', 'fallback']);
  assert.deepEqual(notifications, [{ remainingBatches: 1 }]);
  assert.deepEqual(receipts.map(receipt => receipt.status), ['failed', 'unexecuted']);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'BATCH_REVIEW_INCOMPLETE');
});

test('quota pool state is inherited by later batches and stops futile same-pool attempts', async () => {
  const { runHost } = await import('./antigravity-host.mjs');
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const { attested, batches, catalog, context } = certifiedQuotaBatchFixture(4);
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['claude-opus-x', 'claude-sonnet-x'] },
      { pool_id: 'gemini', models: ['gemini-neon-x'] },
    ] },
  });
  const seen = [];
  const receipts = [];
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';
  const validBatchReview = {
    schema_version: '1.0', mode: 'review', status: 'success',
    coverage: 1, findings: [], message: 'Batch completed.',
  };
  const invokeBatch = (batch, _index, { recordAttempt }) => {
    const batchSpawns = [];
    seen.push(batchSpawns);
    const result = runHost({
      prompt: batch.prompt, cwd: '/tmp/trusted', routingMode: 'enforce',
      model: 'claude-opus-x', fallbackModels: ['claude-sonnet-x', 'gemini-neon-x'],
      modelCatalog: catalog, ...attested, maxRetries: 0,
      onAttemptEvent: () => {}, onDiagnostic: () => {},
      onAttemptReceipt: recordAttempt,
      quotaPoolState: poolState,
      spawn: (_command, args) => {
        const model = args[args.indexOf('--model') + 1];
        batchSpawns.push(model);
        return model === 'gemini-neon-x' ? childFor(JSON.stringify(validBatchReview))
          : childFor('', { stderr: rateLimit, exitCode: 3 });
      },
    });
    return result;
  };
  const result = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch,
    onExecutionReceipt: receipt => receipts.push(receipt),
    writeResult: () => {},
  });
  // Batch 1: Claude Opus is rate limited once, the same-pool Sonnet is skipped and
  // Gemini succeeds. Every later batch skips the whole Claude pool.
  assert.deepEqual(seen.map(spawns => spawns.join('|')), [
    'claude-opus-x|gemini-neon-x',
    'gemini-neon-x',
    'gemini-neon-x',
    'gemini-neon-x',
  ]);
  const attemptModels = receipts.flatMap(receipt => receipt.attempts.map(attempt => attempt.modelId));
  // Skipped same-pool models never appear in any attempted-evidence receipt.
  assert.deepEqual([...new Set(attemptModels)], ['claude-opus-x', 'gemini-neon-x']);
  assert.ok(!attemptModels.includes('claude-sonnet-x'));
  assert.equal(result.status, 'success');
});

test('all-pool exhaustion stops later batches and keeps the review incomplete', async () => {
  const { runHost } = await import('./antigravity-host.mjs');
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const paths = Array.from({ length: 3 }, (_, index) => `src/batch-${index}.js`);
  const { context, batches } = compiledFixture(paths);
  const seen = [];
  const receipts = [];
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['legacy-opus', 'legacy-sonnet'] },
      { pool_id: 'gemini', models: ['legacy-gemini'] },
    ] },
  });
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';
  const invokeBatch = (batch, _index, { recordAttempt }) => runHost({
    prompt: batch.prompt, cwd: '/tmp/trusted',
    env: { OCR_LLM_MODEL: 'legacy-opus', ANTIGRAVITY_FALLBACK_MODEL: 'legacy-gemini' },
    maxRetries: 0, retryDelayMs: 0,
    onAttemptEvent: () => {}, onDiagnostic: () => {},
    onAttemptReceipt: recordAttempt,
    quotaPoolState: poolState,
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return childFor('', { stderr: rateLimit, exitCode: 3 });
    },
  });
  let exhaustionNotifications = 0;
  const result = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch,
    onExecutionReceipt: receipt => receipts.push(receipt),
    onRateLimitExhausted: () => { exhaustionNotifications += 1; },
    writeResult: () => {},
  });
  assert.deepEqual(seen, ['legacy-opus', 'legacy-gemini']);
  assert.deepEqual(receipts.map(receipt => receipt.status), ['failed', 'unexecuted', 'unexecuted']);
  assert.equal(exhaustionNotifications, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'BATCH_REVIEW_INCOMPLETE');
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

test('historical regression: 18 batches collapse repeated claude pool 429s into one recorded attempt', async () => {
  const { runHost } = await import('./antigravity-host.mjs');
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const { attested, batches, catalog, context } = certifiedQuotaBatchFixture(18);
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}\n';
  const validBatchReview = {
    schema_version: '1.0', mode: 'review', status: 'success',
    coverage: 1, findings: [], message: 'Batch completed.',
  };
  // The historical run pattern: Claude Opus and Claude Sonnet always respond with
  // quota pool 429s while Gemini is available as the authorized fallback.
  function buildSpawns() {
    const spawns = [];
    return { spawns, spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      spawns.push(model);
      return model === 'gemini-neon-x' ? childFor(JSON.stringify(validBatchReview))
        : childFor('', { stderr: rateLimit, exitCode: 3 });
    } };
  }

  const historical = buildSpawns();
  const baselineReceipts = [];
  const baselineResult = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch: (batch, _index, { recordAttempt }) => runHost({
      prompt: batch.prompt, cwd: '/tmp/trusted', routingMode: 'enforce',
      model: 'claude-opus-x', fallbackModels: ['claude-sonnet-x', 'gemini-neon-x'],
      modelCatalog: catalog, ...attested, maxRetries: 0,
      onAttemptEvent: () => {}, onDiagnostic: () => {},
      onAttemptReceipt: recordAttempt,
      spawn: historical.spawn,
    }),
    onExecutionReceipt: receipt => baselineReceipts.push(receipt),
    writeResult: () => {},
  });
  // Historical baseline under the current fallback contract: all 18 batches pay
  // both Claude 429s: 18 batches x (opus + sonnet + gemini) = 54 attempts.
  assert.equal(historical.spawns.length, 54);
  assert.equal(historical.spawns.filter(model => model !== 'gemini-neon-x').length, 36);
  assert.equal(baselineReceipts.flatMap(receipt => receipt.attempts)
    .filter(attempt => attempt.status === 'failed').length, 36);
  assert.equal(baselineResult.status, 'success');
  assert.equal(baselineResult.coverage, 1);

  const optimized = buildSpawns();
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['claude-opus-x', 'claude-sonnet-x'] },
      { pool_id: 'gemini', models: ['gemini-neon-x'] },
    ] },
  });
  let claudeCandidates = 0;
  const receipts = [];
  const quotaDiagnostics = [];
  const optimizedResult = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch: (batch, _index, { recordAttempt }) => runHost({
      prompt: batch.prompt, cwd: '/tmp/trusted', routingMode: 'enforce',
      model: 'claude-opus-x', fallbackModels: ['claude-sonnet-x', 'gemini-neon-x'],
      modelCatalog: catalog, ...attested, maxRetries: 0,
      onAttemptEvent: () => {}, onDiagnostic: line => quotaDiagnostics.push(line),
      onAttemptReceipt: recordAttempt,
      quotaPoolState: poolState,
      spawn: (_command, args) => {
        const model = args[args.indexOf('--model') + 1];
        if (model.startsWith('claude-')) claudeCandidates += 1;
        return optimized.spawn(_command, args);
      },
    }),
    onExecutionReceipt: receipt => receipts.push(receipt),
    writeResult: () => {},
  });
  // Optimized: one recorded Claude attempt in batch 1, Gemini executes every batch,
  // and the 35 remaining same-pool candidate slots are skipped without spawning.
  assert.equal(optimized.spawns.length, 19);
  assert.equal(optimized.spawns.filter(model => model.startsWith('claude-')).length, 1);
  assert.equal(optimized.spawns.filter(model => model === 'gemini-neon-x').length, 18);
  assert.equal(claudeCandidates, 1);
  assert.equal(quotaDiagnostics.filter(line => line.startsWith('OCR_QUOTA_POOL_DIAGNOSTIC event=candidate_skipped ')).length, 35);
  assert.equal(receipts.flatMap(receipt => receipt.attempts)
    .filter(attempt => attempt.status === 'failed').length, 1);
  assert.equal(optimizedResult.status, 'success');
  assert.equal(optimizedResult.coverage, 1);
  const successReceipts = receipts.filter(receipt => receipt.status === 'success');
  assert.equal(successReceipts.length, 18);
  assert.equal(successReceipts.every(receipt => receipt.attempts.some(attempt => attempt.status === 'success')), true);
});

test('quota pool state does not leak between independent review executions', async () => {
  const { runHost } = await import('./antigravity-host.mjs');
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['legacy-opus', 'legacy-sonnet'] },
      { pool_id: 'gemini', models: ['legacy-gemini'] },
    ] },
  });
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';
  const runWithState = (state, seen = []) => runHost({
    prompt: 'Review.', cwd: '/tmp/trusted',
    env: { OCR_LLM_MODEL: 'legacy-opus', ANTIGRAVITY_FALLBACK_MODEL: 'legacy-gemini' },
    maxRetries: 0, retryDelayMs: 0, onAttemptEvent: () => {}, onDiagnostic: () => {},
    quotaPoolState: state,
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      seen.push(model);
      return model === 'legacy-opus'
        ? childFor('', { stderr: rateLimit, exitCode: 3 })
        : childFor(JSON.stringify({ schema_version: '1.0', mode: 'review', status: 'success', coverage: 1, findings: [], message: '' }));
    },
  });
  const firstRunModels = [];
  assert.equal((await runWithState(poolState, firstRunModels)).status, 'success');
  assert.deepEqual(firstRunModels, ['legacy-opus', 'legacy-gemini']);
  assert.equal(poolState.evaluate('legacy-opus').blocked, true);
  // A separate, independently created state starts empty: no cross-run leakage.
  const freshState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['legacy-opus', 'legacy-sonnet'] },
      { pool_id: 'gemini', models: ['legacy-gemini'] },
    ] },
  });
  const gateBefore = freshState.evaluate('legacy-opus');
  assert.equal(gateBefore.blocked, false);
  assert.equal(freshState.evaluate('legacy-gemini').blocked, false);
  const secondRunModels = [];
  assert.equal((await runWithState(freshState, secondRunModels)).status, 'success');
  assert.deepEqual(secondRunModels, ['legacy-opus', 'legacy-gemini']);
});

test('a failed recovery probe stays consumed across later batches', async () => {
  const { runHost } = await import('./antigravity-host.mjs');
  const { createQuotaPoolState } = await import('./review-quota-pools.mjs');
  const { attested, batches, catalog, context } = certifiedQuotaBatchFixture(2);
  let now = 1_000;
  const poolState = createQuotaPoolState({
    config: { schema_version: '1', pools: [
      { pool_id: 'claude', models: ['claude-opus-x', 'claude-sonnet-x'] },
      { pool_id: 'gemini', models: ['gemini-neon-x'] },
    ] },
    ttlMs: 100,
    nowMs: () => now,
  });
  poolState.observeRateLimited('claude-opus-x');
  now = 1_100;

  const seen = [];
  const diagnostics = [];
  const receipts = [];
  const validReview = {
    schema_version: '1.0', mode: 'review', status: 'success',
    coverage: 1, findings: [], message: 'Batch completed.',
  };
  const unavailable = 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":503,"code_kind":"http"}\n';
  const result = await runBatchedReview({
    context, batches, prNumber: 123,
    invokeBatch: (batch, _index, { recordAttempt }) => runHost({
      prompt: batch.prompt, cwd: '/tmp/trusted', routingMode: 'enforce',
      model: 'claude-opus-x', fallbackModels: ['claude-sonnet-x', 'gemini-neon-x'],
      modelCatalog: catalog, ...attested, maxRetries: 0,
      onAttemptEvent: () => {}, onDiagnostic: line => diagnostics.push(line),
      onAttemptReceipt: recordAttempt,
      quotaPoolState: poolState,
      spawn: (_command, args) => {
        const model = args[args.indexOf('--model') + 1];
        seen.push(model);
        return model === 'gemini-neon-x'
          ? childFor(JSON.stringify(validReview))
          : childFor('', { stderr: unavailable, exitCode: 3 });
      },
    }),
    onExecutionReceipt: receipt => receipts.push(receipt),
    writeResult: () => {},
  });

  // Batch 1 uses the single expired Claude probe, then succeeds via Gemini.
  // The failed probe must keep Claude suppressed: batch 2 skips both Claude IDs.
  assert.deepEqual(seen, ['claude-opus-x', 'gemini-neon-x', 'gemini-neon-x']);
  assert.equal(diagnostics.filter(line => line.startsWith('OCR_QUOTA_POOL_DIAGNOSTIC event=candidate_skipped ')).length, 3);
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts.map(receipt => receipt.status), ['success', 'success']);
  assert.equal(result.status, 'success');
});

test('bounded timeout recovery replaces only the failed parent coverage, preserves all receipts and chronological invocation indices', async () => {
  const { context } = compiledFixture(Array.from({ length: 9 }, (_, index) => `src/recovery-${index}.js`));
  const limits = { maxFilesPerBatch: 3 };
  const { batches } = compileReviewBatches({ context, limits, prNumber: 123 });
  assert.equal(batches.length, 3);
  const attempted = [], receipts = [], recovered = [], diagnostics = [];
  const result = await runBatchedReview({
    context, batches, limits, prNumber: 123, timeoutRecovery: true,
    onExecutionReceipt: value => receipts.push(value),
    onRecoveryReceipt: value => recovered.push(value),
    onBatchDiagnostic: value => diagnostics.push(value),
    invokeBatch: async (batch, index, { recordAttempt }) => {
      attempted.push({ batch, index });
      const timeout = batch.id === batches[1].id;
      recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: timeout ? 'failed' : 'success' });
      const value = { status: timeout ? 'failed' : 'success', coverage: timeout ? 0 : 1, findings: [], message: '' };
      return timeout ? markReviewTimeout(value) : value;
    },
  });
  assert.equal(result.status, 'success');
  assert.equal(result.coverage, 1);
  assert.deepEqual(receipts.map(value => value.status), ['success', 'failed', 'success']);
  assert.equal(recovered.length, 3);
  assert.ok(recovered.every(value => value.parentBatchId === batches[1].id && value.receipt.status === 'success'));
  assert.deepEqual(recovered.flatMap(value => value.receipt.recordIds).sort(), [...batches[1].recordIds].sort());
  assert.deepEqual(attempted.map(value => value.index), [0, 1, 2, 3, 4, 5]);
  assert.equal(attempted[0].batch.id, batches[0].id);
  assert.equal(attempted.at(-1).batch.id, batches[2].id);
  assert.ok(attempted.slice(2, 5).every(value => value.batch.promptBytes < batches[1].promptBytes));
  assert.equal(diagnostics.filter(value => value.timedOut).length, 1);
});

test('unrecoverable trusted timeout stops subsequent model calls, while an untrusted result cannot request recovery', async () => {
  for (const trusted of [true, false]) {
    const { context, batches } = compiledFixture(['src/a.js', 'src/b.js', 'src/c.js']);
    const calls = [], receipts = [], recovered = [];
    const result = await runBatchedReview({
      context, batches, limits: { maxFilesPerBatch: 1 }, prNumber: 123, timeoutRecovery: true,
      onExecutionReceipt: value => receipts.push(value),
      onRecoveryReceipt: value => recovered.push(value),
      invokeBatch: async (_batch, index, { recordAttempt }) => {
        calls.push(index);
        recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: 'failed' });
        const result = { status: 'failed', coverage: 0, findings: [], message: 'timeout', timedOut: true };
        return trusted ? markReviewTimeout(result) : result;
      },
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.coverage, 0);
    assert.equal(recovered.length, 0);
    assert.deepEqual(calls, trusted ? [0] : [0, 1, 2]);
    assert.deepEqual(receipts.map(value => value.status), trusted
      ? ['failed', 'unexecuted', 'unexecuted'] : ['failed', 'failed', 'failed']);
  }
});

test('timeout recovery never recurses or runs further batches after a failed child', async () => {
  const { context } = compiledFixture(Array.from({ length: 6 }, (_, index) => `src/retry-${index}.js`));
  const limits = { maxFilesPerBatch: 3 };
  const { batches } = compileReviewBatches({ context, limits, prNumber: 123 });
  const receipts = [], recovered = [], calls = [];
  const result = await runBatchedReview({
    context, batches, limits, prNumber: 123, timeoutRecovery: true,
    onExecutionReceipt: value => receipts.push(value),
    onRecoveryReceipt: value => recovered.push(value),
    invokeBatch: async (batch, index, { recordAttempt }) => {
      calls.push(index);
      recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: 'failed' });
      return markReviewTimeout({ status: 'failed', coverage: 0, findings: [], message: 'timeout' });
    },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.coverage, 0);
  assert.deepEqual(calls, [0, 1]);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].receipt.status, 'failed');
  assert.deepEqual(receipts.map(value => value.status), ['failed', 'unexecuted']);
});

test('parallel timeout recovery permits one group per effective worker, with no fourth group or sequential expansion', async () => {
  for (const [concurrency, timeouts, expectedGroups, expectedStatus] of [
    [1, 2, 1, 'failed'], [2, 2, 2, 'success'], [3, 3, 3, 'success'], [3, 4, 3, 'failed'],
  ]) {
    const limits = { maxFilesPerBatch: 3 };
    const { context, batches } = compiledFixture(
      Array.from({ length: 15 }, (_, index) => `src/multi-recovery-${index}.js`), limits);
    assert.equal(batches.length, 5);
    const timeoutIds = new Set(batches.slice(0, timeouts).map(batch => batch.id));
    const receipts = [], recovery = [], indices = [];
    let active = 0, peak = 0;
    const result = await runBatchedReview({
      context, batches, limits, prNumber: 123, concurrency, timeoutRecovery: true,
      onExecutionReceipt: value => receipts.push(value),
      onRecoveryReceipt: value => recovery.push(value),
      invokeBatch: async (batch, index, { recordAttempt }) => {
        indices.push(index);
        active++; peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        const timeout = timeoutIds.has(batch.id);
        recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: timeout ? 'failed' : 'success' });
        const value = { status: timeout ? 'failed' : 'success', coverage: timeout ? 0 : 1, findings: [], message: '' };
        return timeout ? markReviewTimeout(value) : value;
      },
    });
    assert.equal(result.status, expectedStatus, JSON.stringify({
      concurrency, timeouts, expectedGroups, expectedStatus, result, recoveryCount: recovery.length,
    }));
    assert.equal(result.coverage, expectedStatus === 'success' ? 1 : 0);
    assert.equal(peak, concurrency);
    assert.equal(receipts.length, batches.length);
    assert.equal(recovery.length, expectedGroups * 3);
    const recoveredParents = new Set(recovery.map(value => value.parentBatchId));
    assert.equal(recoveredParents.size, expectedGroups);
    for (const id of recoveredParents) {
      const parent = batches.find(batch => batch.id === id);
      assert.ok(timeoutIds.has(id));
      const children = recovery.filter(value => value.parentBatchId === id);
      assert.ok(children.every(value => value.receipt.status === 'success'));
      assert.deepEqual(children.flatMap(value => value.receipt.recordIds).sort(), [...parent.recordIds].sort());
    }
    assert.deepEqual(indices, Array.from({ length: indices.length }, (_, index) => index));
  }
});

test('parallel timeout groups reserve the aggregate 100-batch budget before starting children', async () => {
  const limits = { maxFilesPerBatch: 3 };
  const { context, batches } = compiledFixture(
    Array.from({ length: 291 }, (_, index) => `src/recovery-budget-${index}.js`), limits);
  assert.equal(batches.length, 97);
  for (const timeouts of [1, 2]) {
    const timeoutIds = new Set(batches.slice(0, timeouts).map(batch => batch.id));
    const recovery = [], receipts = [], indices = [];
    const result = await runBatchedReview({
      context, batches, limits, prNumber: 123, concurrency: 3, timeoutRecovery: true,
      onExecutionReceipt: value => receipts.push(value),
      onRecoveryReceipt: value => recovery.push(value),
      invokeBatch: async (batch, index, { recordAttempt }) => {
        indices.push(index);
        const timeout = timeoutIds.has(batch.id);
        recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: timeout ? 'failed' : 'success' });
        const value = { status: timeout ? 'failed' : 'success', coverage: timeout ? 0 : 1, findings: [], message: '' };
        return timeout ? markReviewTimeout(value) : value;
      },
    });
    assert.equal(receipts.length, 97);
    assert.equal(result.status, timeouts === 1 ? 'success' : 'failed');
    assert.equal(result.coverage, timeouts === 1 ? 1 : 0);
    assert.ok(indices.length <= 100);
    assert.ok(new Set(recovery.map(value => value.parentBatchId)).size <= 1);
    if (timeouts === 1) {
      assert.equal(recovery.length, 3);
      assert.equal(indices.length, 100);
    } else {
      // The first reservation consumes the remaining three slots even
      // before its children are invoked; the second timeout stops admission.
      assert.ok(receipts.some(value => value.status === 'unexecuted'));
    }
  }
});

test('a soft stop joins the final in-flight recovery child without permitting further work or partial success', async () => {
  const limits = { maxFilesPerBatch: 3 };
  const { context, batches } = compiledFixture(
    Array.from({ length: 4 }, (_, index) => `src/recovery-stop-${index}.js`), limits);
  assert.equal(batches.length, 2);
  const recovery = [], receipts = [], indices = [];
  let resolveSecond, resolveLast, lastStartedResolve;
  const second = new Promise(resolve => { resolveSecond = resolve; });
  const last = new Promise(resolve => { resolveLast = resolve; });
  const lastStarted = new Promise(resolve => { lastStartedResolve = resolve; });
  let childCount = 0;
  const run = runBatchedReview({
    context, batches, limits, prNumber: 123, concurrency: 2, timeoutRecovery: true,
    onExecutionReceipt: value => receipts.push(value),
    onRecoveryReceipt: value => recovery.push(value),
    invokeBatch: async (batch, index, { recordAttempt }) => {
      indices.push(index);
      const timeout = batches.some(parent => parent.id === batch.id);
      if (batch.id === batches[1].id) await second;
      if (!timeout && ++childCount === 3) { lastStartedResolve(); await last; }
      recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: timeout ? 'failed' : 'success' });
      const value = { status: timeout ? 'failed' : 'success', coverage: timeout ? 0 : 1, findings: [], message: '' };
      return timeout ? markReviewTimeout(value) : value;
    },
  });
  await lastStarted;
  resolveSecond();
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(receipts.length, 2);
  resolveLast();
  const result = await run;
  assert.equal(result.status, 'failed');
  assert.equal(result.coverage, 0);
  assert.equal(recovery.length, 3);
  assert.ok(recovery.every(value => value.receipt.status === 'success'));
  assert.deepEqual(indices, [0, 1, 2, 3, 4]);
});

test('HEAD guard stops remaining batches and preserves failed and unexecuted receipts', async () => {
  const { context, batches } = compiledFixture(['src/a.js', 'src/b.js', 'src/c.js']);
  const controller = new AbortController();
  const receipts = [], calls = [], recovery = [];
  const result = await runBatchedReview({
    context, batches, prNumber: 123, limits: { maxFilesPerBatch: 1 },
    reviewAbortSignal: controller.signal, beforeBatch: async () => !controller.signal.aborted,
    timeoutRecovery: true, onRecoveryReceipt: value => recovery.push(value),
    onExecutionReceipt: value => receipts.push(value),
    invokeBatch: async (_batch, index, { recordAttempt }) => {
      calls.push(index);
      const stopped = index === 1;
      if (stopped) controller.abort('HEAD_CHANGED');
      recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: stopped ? 'failed' : 'success' });
      return { status: stopped ? 'failed' : 'success', coverage: stopped ? 0 : 1, findings: [], message: '' };
    },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'HEAD_CHANGED');
  assert.equal(result.coverage, 0);
  assert.deepEqual(calls, [0, 1]);
  assert.deepEqual(receipts.map(value => value.status), ['success', 'failed', 'unexecuted']);
  assert.equal(recovery.length, 0);
});

test('HEAD validation failure before a batch prevents any invocation and cannot become success', async () => {
  const { context, batches } = compiledFixture();
  const receipts = [];
  const result = await runBatchedReview({
    context, batches, prNumber: 123, limits: { maxFilesPerBatch: 1 },
    beforeBatch: async () => { throw new Error('unavailable'); },
    invokeBatch: async () => { assert.fail('must not invoke'); },
    onExecutionReceipt: value => receipts.push(value),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'HEAD_VALIDATION_FAILED');
  assert.deepEqual(receipts.map(value => value.status), ['unexecuted', 'unexecuted']);
});

test('bounded workers overlap three batches and merge results in original plan order', async () => {
  const { context, batches } = compiledFixture(Array.from({ length: 7 }, (_, index) => `src/parallel-${index}.js`));
  const receipts = [], pending = [];
  let active = 0, peak = 0;
  const run = runBatchedReview({ context, batches, prNumber: 123, limits: { maxFilesPerBatch: 1 }, concurrency: 3,
    onExecutionReceipt: value => receipts.push(value),
    invokeBatch: (batch, index, { recordAttempt, workerIndex }) => new Promise(resolve => {
      active++; peak = Math.max(peak, active);
      pending.push({ index, workerIndex, finish: () => {
        active--;
        recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: 'success' });
        resolve({ status: 'success', coverage: 1, findings: [{ path: batch.files[0], line: 1, message: 'm' }], message: '' });
      } });
    }),
  });
  const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  await tick();
  assert.equal(pending.length, 3);
  assert.equal(new Set(pending.map(value => value.workerIndex)).size, 3);
  pending.splice(1, 1)[0].finish();
  await tick();
  assert.equal(pending.length, 3);
  while (pending.length) { pending.pop().finish(); await tick(); }
  const result = await run;
  assert.equal(peak, 3);
  assert.equal(result.status, 'success');
  assert.equal(receipts.length, 7);
  assert.deepEqual(result.findings.map(value => value.path), batches.map(batch => batch.files[0]));
});

test('parallel rate-limit stop joins in-flight work without starting more batches', async () => {
  const { context, batches } = compiledFixture(Array.from({ length: 6 }, (_, index) => `src/quota-${index}.js`));
  const pending = [], receipts = [];
  const run = runBatchedReview({ context, batches, prNumber: 123, limits: { maxFilesPerBatch: 1 }, concurrency: 3,
    onExecutionReceipt: value => receipts.push(value),
    invokeBatch: (_batch, index, { recordAttempt }) => new Promise(resolve => {
      pending.push({ index, finish: () => {
        const limited = index === 0;
        recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: limited ? 'failed' : 'success' });
        const value = { status: limited ? 'failed' : 'success', coverage: limited ? 0 : 1, findings: [], message: '' };
        resolve(limited ? markRateLimitExhausted(value) : value);
      } });
    }),
  });
  const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  await tick();
  assert.equal(pending.length, 3);
  let completed = false;
  void run.then(() => { completed = true; });
  pending[0].finish();
  await tick();
  assert.equal(completed, false);
  assert.equal(pending.length, 3);
  pending[1].finish();
  await tick();
  assert.equal(completed, false);
  pending[2].finish();
  const result = await run;
  assert.equal(pending.length, 3);
  assert.equal(result.status, 'failed');
  assert.equal(result.coverage, 0);
  assert.equal(receipts.filter(value => value.status === 'unexecuted').length, 3);
  assert.equal(receipts.filter(value => value.status === 'failed').length, 1);
  assert.deepEqual(receipts.filter(value => value.status === 'success').map(value => value.batchId).sort(),
    [batches[1].id, batches[2].id].sort());
});

test('parallel certified Hosts share quota and preserve an interleaved valid attempt stream', async () => {
  const { runHost } = await import('./antigravity-host.mjs');
  const { createParallelQuotaPoolState, parseQuotaPoolConfig } = await import('./review-quota-pools.mjs');
  const { validateParallelQuotaHistory, validateAttemptOrder, validateRoutingAttempts } = await import('./routing-attempts.mjs');
  const { attested, context, batches } = certifiedQuotaBatchFixture(7);
  const primary = 'claude-opus-5-5-high', samePool = 'claude-sonnet-5-5-high', fallback = 'gemini-4-argon-high';
  const config = { schema_version: '1', max_recovery_probes: 1, pools: [
    { pool_id: 'claude', models: [primary, samePool] },
    { pool_id: 'gemini', models: [fallback] },
  ] };
  const catalog = { models: [
    { model_id: primary, certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [samePool, fallback] },
    { model_id: samePool, certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [] },
    { model_id: fallback, certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [] },
  ] };
  const poolState = createParallelQuotaPoolState({ config });
  const journal = [], spawns = [];
  let active = 0, peak = 0;
  const rateLimit = 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n';
  const good = { schema_version: '1.0', mode: 'review', status: 'success', coverage: 1, findings: [], message: '' };
  const result = await runBatchedReview({
    context, batches, prNumber: 123, limits: { maxFilesPerBatch: 1 }, concurrency: 3,
    invokeBatch: (batch, index, { recordAttempt }) => runHost({
      prompt: batch.prompt, cwd: '/tmp/trusted', routingMode: 'enforce',
      model: primary, fallbackModels: [samePool, fallback], modelCatalog: catalog,
      ...attested, maxRetries: 0, runAttemptId: (index + 1).toString(16).repeat(32),
      quotaPoolState: poolState, onAttemptReceipt: recordAttempt, onDiagnostic: () => {},
      onAttemptEvent: event => journal.push({ ...event, batch_index: index + 1, append_sequence: journal.length + 1 }),
      spawn: (_command, args) => {
        const model = args[args.indexOf('--model') + 1];
        spawns.push(model);
        if (model !== fallback) return childFor('', { stderr: rateLimit, exitCode: 3 });
        active++; peak = Math.max(peak, active);
        const child = childFor(JSON.stringify(good), { delayMs: 10 });
        child.once('close', () => { active--; });
        return child;
      },
    }),
  });
  assert.equal(result.status, 'success');
  assert.equal(result.coverage, 1);
  assert.equal(peak, 3);
  assert.equal(spawns.filter(model => model === primary).length, 1);
  assert.equal(spawns.filter(model => model === samePool).length, 0);
  assert.equal(spawns.filter(model => model === fallback).length, 7);
  assert.equal(validateParallelQuotaHistory(journal, parseQuotaPoolConfig(config), 3), true);
  assert.equal(validateAttemptOrder(journal, null, false).completed.length, 8);
  const route = { selected_model_id: primary, fallback_models: [samePool, fallback], selected_strategy: 'deep', effective_mode: 'enforce' };
  const verified = validateRoutingAttempts({ attempts: journal, selectedRoute: route, expectedConcurrency: 3,
    certifiedBundle: { catalog, evidence: { cli_available_models: [primary, samePool, fallback] } } });
  assert.equal(verified.successModel, fallback);
  const reordered = journal.map(value => ({ ...value })).sort((left, right) => left.batch_index - right.batch_index);
  assert.throws(() => validateParallelQuotaHistory(reordered, parseQuotaPoolConfig(config), 3), /AUDIT_EVENT_INVALID/);
});

test('parallel scheduler stops new parents and joins active workers on unresolved process termination', async () => {
  const { context, batches } = compiledFixture(Array.from({ length: 6 }, (_, index) => `src/process-${index}.js`));
  const pending = [], receipts = [];
  let halted = false;
  const run = runBatchedReview({ context, batches, prNumber: 123, limits: { maxFilesPerBatch: 1 }, concurrency: 3,
    isExecutionStopped: () => halted,
    onExecutionReceipt: value => receipts.push(value),
    invokeBatch: (_batch, index, { recordAttempt }) => new Promise(resolve => {
      pending.push(() => {
        if (index === 0) halted = true;
        recordAttempt({ attemptIndex: 1, modelId: 'offline-mock', status: index === 0 ? 'failed' : 'success' });
        resolve({ status: index === 0 ? 'failed' : 'success', coverage: index === 0 ? 0 : 1, findings: [], message: '' });
      });
    }),
  });
  const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  await tick();
  assert.equal(pending.length, 3);
  pending[0]();
  await tick();
  pending[1](); pending[2]();
  const result = await run;
  assert.equal(pending.length, 3);
  assert.equal(result.message, 'AUDIT_INCOMPLETE');
  assert.equal(result.coverage, 0);
  assert.equal(receipts.filter(value => value.status === 'unexecuted').length, 3);
});
