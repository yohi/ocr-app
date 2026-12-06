import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('ocr-engine.yml propagates the same authorized evidence through compilation, validation, and execution', () => {
  const workflow = readFileSync(new URL('../ocr-engine.yml', import.meta.url), 'utf8');
  const hostStepStart = workflow.indexOf('      - name: Run Antigravity review host');
  const hostStepEnd = workflow.indexOf('\n      - name:', hostStepStart + 1);
  assert.notEqual(hostStepStart, -1);
  assert.notEqual(hostStepEnd, -1);
  const hostStep = workflow.slice(hostStepStart, hostStepEnd);

  assert.match(hostStep, /const evidence = phaseACompilation\.evidence;/);
  assert.match(
    hostStep,
    /const compiledPlan = compileReviewBatches\(\{\s*context,\s*evidence,\s*limits,\s*prNumber,\s*\}\);/,
  );
  assert.match(
    hostStep,
    /const planValidation = validateBatchPlan\(\{\s*context,\s*batches: compiledPlan\.batches,\s*evidence,\s*limits,\s*prNumber,\s*\}\);/,
  );
  assert.match(
    hostStep,
    /const result = await runBatchedReview\(\{\s*context,\s*batches: compiledPlan\.batches,\s*evidence,\s*prNumber,\s*limits,/,
  );
});
