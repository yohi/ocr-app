import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDiffCoverage } from './ocr-diff-files.mjs';
import { resolveBatchLimits } from './antigravity-host.mjs';
import { groupFilesIntoBatches } from './ocr-review-batches.mjs';
import { buildBatchEvidence } from './ocr-structural-context.mjs';
import { validatePromptBudget } from './ocr-prompt-budget.mjs';
import { runBatchedReview } from './run-batched-review.mjs';
import { validateReviewResult } from './validate-ocr-result.mjs';
import { validateRoutingAttempts } from './routing-attempts.mjs';

const paths = Array.from({ length: 24 }, (_, index) => `stacks/service-${String(index + 1).padStart(2, '0')}/main.tf`);
const diff = paths.map(path => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  '@@ -1 +1 @@',
  `+resource "service" "${path.split('/')[1]}" {}`,
].join('\n')).join('\n');
const context = { reviewable_files: paths.map(path => ({ path })), diff, rules: { schema_version: '1', groups: [] } };

function setup() {
  const coverage = validateDiffCoverage({ diff, expectedPaths: paths });
  assert.equal(coverage.complete, true);
  const { batches } = groupFilesIntoBatches({ files: paths, diffByFile: Object.fromEntries(coverage.byFile), relations: [], limits: resolveBatchLimits({}) });
  assert.ok(batches.length > 0);
  assert.deepEqual(batches.flatMap(batch => batch.files).sort(), [...paths].sort());
  const evidenceByBatch = batches.map(batch => buildBatchEvidence({
    evidences: batch.files.map(file => buildBatchEvidence({ evidences: [], budget: 6000, maxSymbols: 60 })),
    budget: 6000, maxSymbols: 60,
  }));
  const prompts = batches.map((batch, index) => {
    const prompt = [
      'Review the supplied deterministic OpenCodeReview context.',
      '<ocr_review_context>',
      JSON.stringify({ reviewable_files: context.reviewable_files.filter(file => batch.files.includes(file.path)), diff: batch.diff, rules: context.rules }),
      '</ocr_review_context>',
      evidenceByBatch[index],
    ].join('\n');
    assert.equal(validatePromptBudget({ prompt }).ok, true);
    return prompt;
  });
  return { batches, evidenceByBatch, prompts };
}

test('24-file offline fixture completes the full connection contract', async () => {
  const { batches, prompts } = setup();
  const result = await runBatchedReview({
    context,
    batches,
    evidenceByBatch: prompts.map(() => ''),
    invokeBatch: async batch => ({
      status: 'success', coverage: 1, schema_version: '1.0', findings: [], message: '',
      files: batch.files, diffPresent: true,
    }),
    writeResult: () => {},
  });
  assert.equal(result.status, 'success');
  assert.equal(result.coverage, 1);
  assert.equal(validateReviewResult({ expectedReviewableFiles: paths.length, expectedReviewablePaths: paths, result }).status, 'success');
});

test('partial coverage in one batch fails the whole offline pipeline', async () => {
  const { batches, evidenceByBatch } = setup();
  const result = await runBatchedReview({
    context, batches, evidenceByBatch,
    invokeBatch: async (batch, ...rest) => ({
      status: 'success', coverage: batch.index === 0 ? 0.4 : 1,
      schema_version: '1.0', findings: [], message: '',
      files: batch.files, diffPresent: true,
    }),
    writeResult: () => {},
  });
  assert.equal(result.status, 'failed');
  assert.ok(result.coverage < 1);
  assert.throws(() => validateReviewResult({ expectedReviewableFiles: paths.length, expectedReviewablePaths: paths, result }), /OCR review failed|coverage/);
});

test('oversized final prompt fails closed instead of being sent', async () => {
  const { batches, evidenceByBatch } = setup();
  const result = await runBatchedReview({
    context, batches, evidenceByBatch,
    invokeBatch: async () => {
      if (!validatePromptBudget({ prompt: 'x'.repeat(60001) }).ok) throw new Error('REVIEW_INPUT_TOO_LARGE');
      return { status: 'success', coverage: 1, findings: [], message: '', files: [], diffPresent: true };
    },
    writeResult: () => {},
  });
  assert.equal(result.status, 'failed');
});

test('two batch audit chains validate in the offline fixture', () => {
  const idA = 'a'.repeat(32);
  const idB = 'b'.repeat(32);
  const batchEvent = fields => ({ schema_version: '1', run_attempt_id: idA, attempt_index: 1, event: 'attempt_started',
    model: 'primary', result: null, timestamp: '2026-10-20T12:00:00.000Z', duration_ms: null, host_status: null, ...fields });
  const chain = (id, batch, model) => [
    batchEvent({ run_attempt_id: id, batch_index: batch, model }),
    batchEvent({ run_attempt_id: id, batch_index: batch, event: 'attempt_completed', model, result: 'host_validated_success', duration_ms: 1 }),
    batchEvent({ run_attempt_id: id, batch_index: batch, event: 'host_completed', attempt_index: null, model: null,
      result: null, duration_ms: 1, host_status: 'success' }),
  ];
  const attempts = [...chain(idA, 1, 'primary'), ...chain(idB, 2, 'primary')];
  const route = { selected_model_id: 'primary', fallback_models: [], effective_mode: 'enforce', decision_llm_enabled: false, selected_strategy: 'deep' };
  const bundle = { catalog: { models: [{ model_id: 'primary', capability_tier: 'deep', certification_status: 'certified' }] },
    evidence: { cli_available_models: ['primary'] } };
  const validated = validateRoutingAttempts({ attempts, selectedRoute: route, certifiedBundle: bundle });
  assert.deepEqual(validated.successModels, ['primary']);
  assert.equal(validated.attemptedModels.length, 2);
});
