import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDirectory = path.resolve(here, '../../../fixtures/ocr-codegraph-benchmark');

async function summarizeBenchmark(input) {
  const benchmark = await import('./ocr-codegraph-benchmark.mjs').catch(() => null);
  assert.equal(typeof benchmark?.summarizeBenchmark, 'function', 'benchmark summarizer must be implemented');
  return benchmark.summarizeBenchmark(input);
}

const confirmedTruth = [{
  fixtureId: 'synthetic-pr-001',
  snapshotId: 'synthetic-pr-001@v1',
  reviewStatus: 'owner-confirmed',
  findings: [
    {
      id: 'TRUTH-001',
      anchor: { path: 'src/payment.js', startLine: 12, endLine: 12 },
      evidence: 'The changed guard accepts a negative amount.',
      severity: 'critical',
    },
    {
      id: 'TRUTH-002',
      anchor: { path: 'src/payment.js', startLine: 28, endLine: 28 },
      evidence: 'The changed branch skips the required ownership check.',
      severity: 'major',
    },
    {
      id: 'TRUTH-003',
      anchor: { path: 'src/payment.js', startLine: 41, endLine: 41 },
      evidence: 'The changed fallback returns stale metadata.',
      severity: 'major',
    },
  ],
}];

function successfulRun(overrides = {}) {
  return {
    runId: 'baseline-001-r1',
    fixtureId: 'synthetic-pr-001',
    snapshotId: 'synthetic-pr-001@v1',
    method: 'baseline',
    repeat: 1,
    requestedModelId: 'low-cost-review-v1',
    actualAttemptedModelIds: ['low-cost-review-v1'],
    fallbackModelIds: [],
    status: 'success',
    findings: [],
    promptBytes: 1024,
    costUsd: 0.01,
    inputTokens: 800,
    outputTokens: 120,
    modelCalls: 1,
    retries: 0,
    rateLimits: 0,
    elapsedMs: 900,
    ...overrides,
  };
}

test('summarizeBenchmark computes literal TP, FP, FN, precision, recall, and major misses', async () => {
  const result = await summarizeBenchmark({
    truth: confirmedTruth,
    runs: [successfulRun({
      findings: [
        { adjudication: 'true_positive', truthFindingId: 'TRUTH-001' },
        { adjudication: 'true_positive', truthFindingId: 'TRUTH-002' },
        {
          adjudication: 'false_positive',
          findingId: 'MODEL-ONLY-001',
          anchor: { path: 'src/payment.js', startLine: 54 },
          evidence: 'The model reports a non-defect.',
          severity: 'low',
        },
      ],
    })],
  });

  assert.deepEqual(
    {
      tp: result.methods.baseline.tp,
      fp: result.methods.baseline.fp,
      fn: result.methods.baseline.fn,
      precision: result.methods.baseline.precision,
      recall: result.methods.baseline.recall,
      criticalMajorMisses: result.methods.baseline.criticalMajorMisses,
    },
    {
      tp: 2,
      fp: 1,
      fn: 1,
      precision: 2 / 3,
      recall: 2 / 3,
      criticalMajorMisses: 1,
    },
  );
  assert.equal(result.methods.baseline.scoredRuns, 1);
});

test('failed, unexecuted, 429, and token-unknown runs remain visible in the method report', async () => {
  const result = await summarizeBenchmark({
    truth: [{
      fixtureId: 'synthetic-pr-001',
      snapshotId: 'synthetic-pr-001@v1',
      reviewStatus: 'owner-confirmed',
      findings: [],
    }],
    runs: [
      successfulRun({ findings: [] }),
      successfulRun({
        runId: 'baseline-001-r2',
        repeat: 2,
        status: 'failed',
        failureReason: '429_EXHAUSTED',
        inputTokens: 100,
        outputTokens: null,
        costUsd: null,
        modelCalls: 3,
        retries: 2,
        rateLimits: 3,
        elapsedMs: 5000,
      }),
      successfulRun({
        runId: 'baseline-001-r3',
        repeat: 3,
        status: 'unexecuted',
        failureReason: 'PHASE_A_MODEL_ACTIVATION_NOT_APPROVED',
        actualAttemptedModelIds: [],
        promptBytes: null,
        costUsd: 0,
        inputTokens: null,
        outputTokens: null,
        modelCalls: 0,
        retries: 0,
        rateLimits: 0,
        elapsedMs: null,
      }),
    ],
  });

  const method = result.methods.baseline;
  assert.equal(method.scoredRuns, 1);
  assert.equal(method.failedRuns, 1);
  assert.equal(method.unexecutedRuns, 1);
  assert.ok(method.failures.some(item => item.runId === 'baseline-001-r2' && item.code === 'RUN_FAILED'));
  assert.ok(method.failures.some(item => item.runId === 'baseline-001-r2' && item.code === 'RATE_LIMITED'));
  assert.ok(method.failures.some(item => item.runId === 'baseline-001-r3' && item.code === 'RUN_UNEXECUTED'));
  assert.ok(method.failures.some(item => item.runId === 'baseline-001-r2' && item.code === 'TOKEN_USAGE_UNKNOWN'));
  assert.equal(method.usage.inputTokens.total, null);
  assert.equal(method.usage.inputTokens.knownTotal, 900);
  assert.equal(method.usage.inputTokens.unknownRuns, 1);
  assert.equal(method.usage.outputTokens.total, null);
  assert.equal(method.usage.outputTokens.unknownRuns, 2);
  assert.equal(method.usage.modelCalls.total, 4);
  assert.equal(method.usage.rateLimits.total, 3);
  assert.equal(method.usage.costUsd.total, null);
  assert.equal(method.usage.costUsd.knownTotal, 0.01);
  assert.equal(method.usage.costUsd.unknownRuns, 1);
  const limitedRun = method.runRecords.find(item => item.runId === 'baseline-001-r2');
  assert.equal(limitedRun.requestedModelId, 'low-cost-review-v1');
  assert.deepEqual(limitedRun.actualAttemptedModelIds, ['low-cost-review-v1']);
  assert.deepEqual(limitedRun.fallbackModelIds, []);
  assert.equal(limitedRun.status, 'failed');
  assert.equal(limitedRun.failureReason, '429_EXHAUSTED');
  assert.equal(limitedRun.promptBytes, 1024);
  assert.equal(limitedRun.costUsd, null);
  assert.equal(limitedRun.inputTokens, 100);
  assert.equal(limitedRun.outputTokens, null);
  assert.equal(limitedRun.modelCalls, 3);
  assert.equal(limitedRun.retries, 2);
  assert.equal(limitedRun.rateLimits, 3);
  assert.equal(limitedRun.elapsedMs, 5000);
  const unexecutedRun = method.runRecords.find(item => item.runId === 'baseline-001-r3');
  assert.equal(unexecutedRun.status, 'unexecuted');
  assert.equal(unexecutedRun.failureReason, 'PHASE_A_MODEL_ACTIVATION_NOT_APPROVED');
  assert.deepEqual(unexecutedRun.actualAttemptedModelIds, []);
  assert.deepEqual(unexecutedRun.fallbackModelIds, []);
  assert.equal(unexecutedRun.promptBytes, null);
  assert.equal(unexecutedRun.costUsd, 0);
});

test('unknown prompt bytes are distinct from unknown token usage', async () => {
  const result = await summarizeBenchmark({
    truth: [{
      fixtureId: 'synthetic-pr-001',
      snapshotId: 'synthetic-pr-001@v1',
      reviewStatus: 'owner-confirmed',
      findings: [],
    }],
    runs: [successfulRun({ findings: [], promptBytes: null })],
  });

  const method = result.methods.baseline;
  assert.ok(method.failures.some(item => item.code === 'PROMPT_BYTES_UNKNOWN'));
  assert.ok(!method.failures.some(item => item.code === 'TOKEN_USAGE_UNKNOWN'));
  assert.equal(method.usage.promptBytes.total, null);
  assert.equal(method.usage.inputTokens.total, 800);
});

test('different or unknown actual attempt models are not scored as same-model successes', async () => {
  const result = await summarizeBenchmark({
    truth: [{
      fixtureId: 'synthetic-pr-001',
      snapshotId: 'synthetic-pr-001@v1',
      reviewStatus: 'owner-confirmed',
      findings: [],
    }],
    runs: [
      successfulRun({ findings: [] }),
      successfulRun({
        runId: 'candidate-001-r1',
        method: 'candidate',
        findings: [],
        fallbackModelIds: ['premium-review-v2'],
        actualAttemptedModelIds: ['low-cost-review-v1', 'premium-review-v2'],
      }),
      successfulRun({
        runId: 'candidate-001-r2',
        method: 'candidate',
        repeat: 2,
        findings: [],
        actualAttemptedModelIds: [],
      }),
    ],
  });

  assert.equal(result.methods.baseline.scoredRuns, 1);
  assert.equal(result.methods.candidate.scoredRuns, 0);
  assert.ok(result.methods.candidate.failures.some(item =>
    item.runId === 'candidate-001-r1' && item.code === 'ACTUAL_MODEL_MISMATCH'));
  assert.ok(result.methods.candidate.failures.some(item =>
    item.runId === 'candidate-001-r2' && item.code === 'ACTUAL_MODEL_UNKNOWN'));
  assert.equal(result.comparison.sameRequestedModel, true);
  assert.equal(result.comparison.eligible, false);
});

test('truth awaiting Owner confirmation stays unscored and appears in the review queue', async () => {
  const result = await summarizeBenchmark({
    truth: [{
      fixtureId: 'synthetic-pr-001',
      snapshotId: 'synthetic-pr-001@v1',
      reviewStatus: 'pending-owner-confirmation',
      findings: confirmedTruth[0].findings,
    }],
    runs: [successfulRun({
      status: 'unexecuted',
      failureReason: 'PHASE_A_MODEL_ACTIVATION_NOT_APPROVED',
      actualAttemptedModelIds: [],
      promptBytes: null,
      inputTokens: null,
      outputTokens: null,
      modelCalls: 0,
      retries: 0,
      rateLimits: 0,
      elapsedMs: null,
    })],
  });

  assert.equal(result.truthReview.pendingOwnerConfirmationFixtures, 1);
  assert.equal(result.methods.baseline.scoredRuns, 0);
  assert.equal(result.methods.baseline.precision, null);
  assert.ok(result.methods.baseline.failures.some(item => item.code === 'TRUTH_PENDING_OWNER_CONFIRMATION'));
  assert.equal(result.humanReviewRequired[0].kind, 'truth_confirmation');
  assert.equal(result.comparison.pairedQuality.baseline.recall, null);
  assert.ok(result.comparison.unpairedReasons.excludedRuns.baseline.some(item =>
    item.code === 'TRUTH_PENDING_OWNER_CONFIRMATION'));
});

test('successful output with a different snapshot identity is excluded from the score', async () => {
  const result = await summarizeBenchmark({
    truth: [{
      fixtureId: 'synthetic-pr-001',
      snapshotId: 'synthetic-pr-001@v1',
      reviewStatus: 'owner-confirmed',
      findings: [],
    }],
    runs: [successfulRun({ snapshotId: 'synthetic-pr-001@wrong-snapshot', findings: [] })],
  });

  assert.equal(result.methods.baseline.scoredRuns, 0);
  assert.ok(result.methods.baseline.failures.some(item => item.code === 'SNAPSHOT_ID_MISMATCH'));
});

test('matching requested and actual models make a two-method comparison eligible only with scored runs', async () => {
  const truth = [{
    fixtureId: 'synthetic-pr-001',
    snapshotId: 'synthetic-pr-001@v1',
    reviewStatus: 'owner-confirmed',
    findings: [],
  }];
  const result = await summarizeBenchmark({
    truth,
    runs: [
      successfulRun({ findings: [] }),
      successfulRun({
        runId: 'candidate-001-r1',
        method: 'candidate',
        findings: [],
      }),
    ],
  });

  assert.equal(result.comparison.sameRequestedModel, true);
  assert.equal(result.comparison.requestedModelId, 'low-cost-review-v1');
  assert.equal(result.comparison.eligible, true);
  assert.equal(result.comparison.state, 'plan_unknown');
  assert.ok(result.comparison.reasons.includes('PLANNED_SLOT_MANIFEST_UNKNOWN'));
});

test('paired quality uses complete requested slots and reports both methods separately', async () => {
  const truth = [
    {
      fixtureId: 'fixture-a',
      snapshotId: 'fixture-a@v1',
      reviewStatus: 'owner-confirmed',
      findings: [{
        id: 'TRUTH-A',
        anchor: { path: 'src/a.js', startLine: 1 },
        evidence: 'Fixture A defect.',
        severity: 'major',
      }],
    },
    {
      fixtureId: 'fixture-b',
      snapshotId: 'fixture-b@v1',
      reviewStatus: 'owner-confirmed',
      findings: [{
        id: 'TRUTH-B',
        anchor: { path: 'src/b.js', startLine: 1 },
        evidence: 'Fixture B defect.',
        severity: 'critical',
      }],
    },
  ];
  const tp = truthFindingId => [{
    adjudication: 'true_positive',
    truthFindingId,
  }];
  const result = await summarizeBenchmark({
    truth,
    plannedComparisonSlots: [
      { fixtureId: 'fixture-a', snapshotId: 'fixture-a@v1', repeat: 1 },
      { fixtureId: 'fixture-b', snapshotId: 'fixture-b@v1', repeat: 1 },
    ],
    runs: [
      successfulRun({
        runId: 'baseline-a',
        fixtureId: 'fixture-a',
        snapshotId: 'fixture-a@v1',
        findings: tp('TRUTH-A'),
      }),
      successfulRun({
        runId: 'candidate-a',
        fixtureId: 'fixture-a',
        snapshotId: 'fixture-a@v1',
        method: 'candidate',
        findings: tp('TRUTH-A'),
      }),
      successfulRun({
        runId: 'baseline-b',
        fixtureId: 'fixture-b',
        snapshotId: 'fixture-b@v1',
        findings: [],
      }),
      successfulRun({
        runId: 'candidate-b',
        fixtureId: 'fixture-b',
        snapshotId: 'fixture-b@v1',
        method: 'candidate',
        findings: tp('TRUTH-B'),
      }),
    ],
  });

  assert.equal(result.methods.baseline.recall, 0.5);
  assert.equal(result.methods.candidate.recall, 1);
  assert.equal(result.comparison.state, 'complete');
  assert.equal(result.comparison.plannedSlotCount, 2);
  assert.equal(result.comparison.pairedRunCount, 2);
  assert.equal(result.comparison.baselineOnlyScoredRunCount, 0);
  assert.equal(result.comparison.candidateOnlyScoredRunCount, 0);
  assert.deepEqual(result.comparison.pairedQuality.baseline, {
    tp: 1,
    fp: 0,
    fn: 1,
    precision: 1,
    recall: 0.5,
    criticalMajorMisses: 1,
  });
  assert.deepEqual(result.comparison.pairedQuality.candidate, {
    tp: 2,
    fp: 0,
    fn: 0,
    precision: 1,
    recall: 1,
    criticalMajorMisses: 0,
  });
  assert.deepEqual(
    result.comparison.pairedSlots.map(slot => slot.identity),
    [
      {
        fixtureId: 'fixture-a',
        snapshotId: 'fixture-a@v1',
        repeat: 1,
        requestedModelId: 'low-cost-review-v1',
        actualModelId: 'low-cost-review-v1',
      },
      {
        fixtureId: 'fixture-b',
        snapshotId: 'fixture-b@v1',
        repeat: 1,
        requestedModelId: 'low-cost-review-v1',
        actualModelId: 'low-cost-review-v1',
      },
    ],
  );
});

test('partial paired comparison does not confuse a failed difficult fixture with quality improvement', async () => {
  const truth = [
    {
      fixtureId: 'fixture-a',
      snapshotId: 'fixture-a@v1',
      reviewStatus: 'owner-confirmed',
      findings: [{
        id: 'TRUTH-A',
        anchor: { path: 'src/a.js', startLine: 1 },
        evidence: 'Fixture A defect.',
        severity: 'major',
      }],
    },
    {
      fixtureId: 'fixture-b',
      snapshotId: 'fixture-b@v1',
      reviewStatus: 'owner-confirmed',
      findings: [{
        id: 'TRUTH-B',
        anchor: { path: 'src/b.js', startLine: 1 },
        evidence: 'Fixture B defect.',
        severity: 'critical',
      }],
    },
  ];
  const result = await summarizeBenchmark({
    truth,
    plannedComparisonSlots: [
      { fixtureId: 'fixture-a', snapshotId: 'fixture-a@v1', repeat: 1 },
      { fixtureId: 'fixture-b', snapshotId: 'fixture-b@v1', repeat: 1 },
    ],
    runs: [
      successfulRun({
        runId: 'baseline-a',
        fixtureId: 'fixture-a',
        snapshotId: 'fixture-a@v1',
        findings: [{ adjudication: 'true_positive', truthFindingId: 'TRUTH-A' }],
      }),
      successfulRun({
        runId: 'candidate-a',
        fixtureId: 'fixture-a',
        snapshotId: 'fixture-a@v1',
        method: 'candidate',
        findings: [{ adjudication: 'true_positive', truthFindingId: 'TRUTH-A' }],
      }),
      successfulRun({
        runId: 'baseline-b',
        fixtureId: 'fixture-b',
        snapshotId: 'fixture-b@v1',
        findings: [],
      }),
      successfulRun({
        runId: 'candidate-b',
        fixtureId: 'fixture-b',
        snapshotId: 'fixture-b@v1',
        method: 'candidate',
        status: 'failed',
        failureReason: '429_EXHAUSTED',
        rateLimits: 3,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
      }),
    ],
  });

  assert.equal(result.methods.baseline.recall, 0.5);
  assert.equal(result.methods.candidate.recall, 1);
  assert.equal(result.methods.candidate.failedRuns, 1);
  assert.equal(result.methods.candidate.usage.inputTokens.total, null);
  assert.equal(result.methods.candidate.usage.inputTokens.unknownRuns, 1);
  assert.equal(result.comparison.state, 'partial');
  assert.equal(result.comparison.eligible, true);
  assert.equal(result.comparison.plannedSlotCount, 2);
  assert.equal(result.comparison.pairedRunCount, 1);
  assert.equal(result.comparison.baselineOnlyScoredRunCount, 1);
  assert.equal(result.comparison.candidateOnlyScoredRunCount, 0);
  assert.equal(result.comparison.pairedQuality.baseline.recall, 1);
  assert.equal(result.comparison.pairedQuality.candidate.recall, 1);
  assert.ok(result.comparison.unpairedReasons.excludedRuns.candidate.some(item =>
    item.runId === 'candidate-b' && item.code === 'RATE_LIMITED'));
  assert.equal(result.comparison.unpairedReasons.baseline[0].reason, 'COUNTERPART_NOT_SCORED');
  assert.ok(result.comparison.unpairedReasons.baseline[0].failureCodes.includes('RUN_FAILED'));
});

test('a failed exact counterpart takes precedence over a different successful repeat', async () => {
  const truth = [{
    fixtureId: 'synthetic-pr-001',
    snapshotId: 'synthetic-pr-001@v1',
    reviewStatus: 'owner-confirmed',
    findings: [],
  }];
  const result = await summarizeBenchmark({
    truth,
    runs: [
      successfulRun({ runId: 'baseline-r1', findings: [] }),
      successfulRun({
        runId: 'candidate-failed-r1',
        method: 'candidate',
        status: 'failed',
        failureReason: 'PROVIDER_ERROR',
        findings: [],
      }),
      successfulRun({
        runId: 'candidate-success-r2',
        method: 'candidate',
        repeat: 2,
        findings: [],
      }),
    ],
  });

  assert.equal(result.comparison.unpairedReasons.baseline[0].reason, 'COUNTERPART_NOT_SCORED');
});

test('unpaired scored runs retain method-only counts and have UNKNOWN paired metrics', async () => {
  const truth = [
    {
      fixtureId: 'fixture-a',
      snapshotId: 'fixture-a@v1',
      reviewStatus: 'owner-confirmed',
      findings: [],
    },
    {
      fixtureId: 'fixture-b',
      snapshotId: 'fixture-b@v1',
      reviewStatus: 'owner-confirmed',
      findings: [],
    },
  ];
  const result = await summarizeBenchmark({
    truth,
    plannedComparisonSlots: [
      { fixtureId: 'fixture-a', snapshotId: 'fixture-a@v1', repeat: 1 },
      { fixtureId: 'fixture-b', snapshotId: 'fixture-b@v1', repeat: 1 },
    ],
    runs: [
      successfulRun({
        runId: 'baseline-only',
        fixtureId: 'fixture-a',
        snapshotId: 'fixture-a@v1',
        findings: [],
      }),
      successfulRun({
        runId: 'candidate-only',
        fixtureId: 'fixture-b',
        snapshotId: 'fixture-b@v1',
        method: 'candidate',
        findings: [],
      }),
    ],
  });

  assert.equal(result.methods.baseline.scoredRuns, 1);
  assert.equal(result.methods.candidate.scoredRuns, 1);
  assert.equal(result.comparison.state, 'unavailable');
  assert.equal(result.comparison.pairedRunCount, 0);
  assert.equal(result.comparison.baselineOnlyScoredRunCount, 1);
  assert.equal(result.comparison.candidateOnlyScoredRunCount, 1);
  assert.deepEqual(result.comparison.pairedQuality.baseline, {
    tp: null,
    fp: null,
    fn: null,
    precision: null,
    recall: null,
    criticalMajorMisses: null,
  });
  assert.deepEqual(result.comparison.pairedQuality.candidate, result.comparison.pairedQuality.baseline);
  assert.ok(result.comparison.reasons.includes('NO_PAIRED_COMPARABLE_RUNS'));
});

test('pair identity requires matching fixture, snapshot, repeat, requested and verified actual models', async () => {
  const truth = [{
    fixtureId: 'synthetic-pr-001',
    snapshotId: 'synthetic-pr-001@v1',
    reviewStatus: 'owner-confirmed',
    findings: [],
  }];
  const baseline = successfulRun({ findings: [] });
  const cases = [
    {
      name: 'repeat mismatch',
      candidate: successfulRun({ runId: 'candidate-repeat', method: 'candidate', repeat: 2, findings: [] }),
      reason: 'REPEAT_MISMATCH',
    },
    {
      name: 'snapshot mismatch',
      candidate: successfulRun({
        runId: 'candidate-snapshot',
        method: 'candidate',
        snapshotId: 'synthetic-pr-001@other',
        findings: [],
      }),
      reason: 'SNAPSHOT_ID_MISMATCH',
    },
    {
      name: 'requested and actual model mismatch',
      candidate: successfulRun({
        runId: 'candidate-model',
        method: 'candidate',
        requestedModelId: 'different-review-v2',
        actualAttemptedModelIds: ['different-review-v2'],
        findings: [],
      }),
      reason: 'REQUESTED_MODEL_MISMATCH',
    },
    {
      name: 'unverified actual model mismatch',
      candidate: successfulRun({
        runId: 'candidate-actual',
        method: 'candidate',
        actualAttemptedModelIds: ['different-review-v2'],
        fallbackModelIds: ['different-review-v2'],
        findings: [],
      }),
      reason: 'ACTUAL_MODEL_MISMATCH',
    },
  ];

  for (const scenario of cases) {
    const result = await summarizeBenchmark({
      truth,
      plannedComparisonSlots: [{ fixtureId: 'synthetic-pr-001', snapshotId: 'synthetic-pr-001@v1', repeat: 1 }],
      runs: [baseline, scenario.candidate],
    });
    assert.equal(result.comparison.pairedRunCount, 0, scenario.name);
    assert.equal(result.comparison.pairedQuality.baseline.recall, null, scenario.name);
    assert.ok(result.comparison.reasons.includes(scenario.reason), scenario.name);
  }
});

test('same-slot model failures take precedence over unrelated repeat mismatches', async () => {
  const baseline = successfulRun({ findings: [] });
  const candidateModelMismatch = successfulRun({
    runId: 'candidate-model-mismatch',
    method: 'candidate',
    actualAttemptedModelIds: ['other-review-v1'],
    fallbackModelIds: ['other-review-v1'],
    findings: [],
  });
  const candidateOtherRepeat = successfulRun({
    runId: 'candidate-repeat-2',
    method: 'candidate',
    repeat: 2,
    findings: [],
  });
  const result = await summarizeBenchmark({
    truth: confirmedTruth,
    plannedComparisonSlots: [
      { fixtureId: baseline.fixtureId, snapshotId: baseline.snapshotId, repeat: 1 },
      { fixtureId: baseline.fixtureId, snapshotId: baseline.snapshotId, repeat: 2 },
    ],
    runs: [baseline, candidateModelMismatch, candidateOtherRepeat],
  });

  assert.equal(result.comparison.baselineOnlyScoredRunCount, 1);
  assert.equal(result.comparison.unpairedReasons.baseline[0].reason, 'ACTUAL_MODEL_MISMATCH');
});

test('duplicate run IDs are excluded rather than double-counted across methods', async () => {
  const truth = [{
    fixtureId: 'synthetic-pr-001',
    snapshotId: 'synthetic-pr-001@v1',
    reviewStatus: 'owner-confirmed',
    findings: [],
  }];
  const repeated = successfulRun({ runId: 'duplicate-run-id', findings: [] });
  const result = await summarizeBenchmark({
    truth,
    runs: [
      repeated,
      { ...repeated, method: 'candidate' },
    ],
  });

  assert.equal(result.methods.baseline.successfulRuns, 0);
  assert.equal(result.methods.candidate.successfulRuns, 0);
  assert.ok(result.failures.some(item =>
    item.runId === 'duplicate-run-id' && item.code === 'RUN_ID_DUPLICATE'));
  assert.equal(result.comparison.pairedRunCount, 0);
  assert.ok(result.comparison.unpairedReasons.excludedRuns.benchmark.some(item =>
    item.runId === 'duplicate-run-id' && item.code === 'RUN_ID_DUPLICATE'));
});

test('duplicate run IDs do not make another valid run slot look duplicated', async () => {
  const secondTruth = {
    fixtureId: 'synthetic-pr-002',
    snapshotId: 'synthetic-pr-002@v1',
    reviewStatus: 'owner-confirmed',
    findings: [],
  };
  const result = await summarizeBenchmark({
    truth: [...confirmedTruth, secondTruth],
    runs: [
      successfulRun({ runId: 'shared-run-id', findings: [] }),
      successfulRun({
        runId: 'shared-run-id',
        fixtureId: secondTruth.fixtureId,
        snapshotId: secondTruth.snapshotId,
        method: 'candidate',
        findings: [],
      }),
      successfulRun({ runId: 'baseline-valid', findings: [] }),
    ],
  });

  assert.equal(result.methods.baseline.scoredRuns, 1);
  assert.deepEqual(result.methods.baseline.scoredRunSlots.map(slot => slot.repeat), [1]);
  assert.ok(result.failures.some(item =>
    item.runId === 'shared-run-id' && item.code === 'RUN_ID_DUPLICATE'));
  assert.ok(!result.failures.some(item =>
    item.runId === 'baseline-valid' && item.code === 'RUN_SLOT_DUPLICATE'));
});

test('run IDs are deduplicated only after each run identity is validated', async () => {
  const result = await summarizeBenchmark({
    truth: confirmedTruth,
    runs: [
      successfulRun({ runId: 'shared-run-id', fixtureId: '', findings: [] }),
      successfulRun({ runId: 'shared-run-id', findings: [] }),
    ],
  });

  assert.equal(result.methods.baseline.scoredRuns, 1);
  assert.ok(result.failures.some(item =>
    item.runId === 'shared-run-id' && item.code === 'RUN_IDENTITY_INVALID'));
  assert.ok(!result.failures.some(item =>
    item.runId === 'shared-run-id' && item.code === 'RUN_ID_DUPLICATE'));
});

test('excludedRuns contains failures only for runs that were not scored', async () => {
  const truth = [{
    fixtureId: 'synthetic-pr-001',
    snapshotId: 'synthetic-pr-001@v1',
    reviewStatus: 'owner-confirmed',
    findings: [],
  }];
  const result = await summarizeBenchmark({
    truth,
    plannedComparisonSlots: [
      { fixtureId: 'synthetic-pr-001', snapshotId: 'synthetic-pr-001@v1', repeat: 1 },
    ],
    runs: [
      successfulRun({
        runId: 'baseline-scored-with-metadata-gaps',
        promptBytes: null,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        findings: [],
      }),
      successfulRun({
        runId: 'candidate-failed',
        method: 'candidate',
        status: 'failed',
        failureReason: 'PROVIDER_ERROR',
        findings: [],
      }),
    ],
  });

  assert.equal(result.methods.baseline.scoredRuns, 1);
  assert.ok(result.methods.baseline.failures.some(item =>
    item.runId === 'baseline-scored-with-metadata-gaps' && item.code === 'COST_UNKNOWN'));
  assert.ok(!result.comparison.unpairedReasons.excludedRuns.baseline.some(item =>
    item.runId === 'baseline-scored-with-metadata-gaps'));
  assert.ok(result.comparison.unpairedReasons.excludedRuns.candidate.some(item =>
    item.runId === 'candidate-failed' && item.code === 'RUN_FAILED'));
});

test('duplicate fixture/method/repeat slots are excluded even when run IDs differ', async () => {
  const truth = [{
    fixtureId: 'synthetic-pr-001',
    snapshotId: 'synthetic-pr-001@v1',
    reviewStatus: 'owner-confirmed',
    findings: [],
  }];
  const first = successfulRun({ runId: 'baseline-slot-a', findings: [] });
  const second = successfulRun({ runId: 'baseline-slot-b', findings: [] });
  const result = await summarizeBenchmark({ truth, runs: [first, second] });

  assert.equal(result.methods.baseline.scoredRuns, 0);
  assert.ok(result.failures.some(item => item.code === 'RUN_SLOT_DUPLICATE'));
  assert.equal(result.comparison.pairedRunCount, 0);
  assert.ok(result.comparison.unpairedReasons.excludedRuns.benchmark.some(item =>
    item.code === 'RUN_SLOT_DUPLICATE'));
});

test('comparison eligibility requires a shared fixture/snapshot/repeat pair', async () => {
  const truth = [
    {
      fixtureId: 'synthetic-pr-001',
      snapshotId: 'synthetic-pr-001@v1',
      reviewStatus: 'owner-confirmed',
      findings: [],
    },
    {
      fixtureId: 'synthetic-pr-002',
      snapshotId: 'synthetic-pr-002@v1',
      reviewStatus: 'owner-confirmed',
      findings: [],
    },
  ];
  const baseline = successfulRun({ findings: [] });
  const unpairedRuns = [
    successfulRun({
      runId: 'candidate-other-fixture',
      method: 'candidate',
      fixtureId: 'synthetic-pr-002',
      snapshotId: 'synthetic-pr-002@v1',
      findings: [],
    }),
    successfulRun({
      runId: 'candidate-other-repeat',
      method: 'candidate',
      repeat: 2,
      findings: [],
    }),
  ];

  for (const candidate of unpairedRuns) {
    const result = await summarizeBenchmark({ truth, runs: [baseline, candidate] });
    assert.equal(result.methods.baseline.scoredRuns, 1);
    assert.equal(result.methods.candidate.scoredRuns, 1);
    assert.equal(result.comparison.sameRequestedModel, true);
    assert.equal(result.comparison.pairedRunCount, 0);
    assert.equal(result.comparison.eligible, false);
    assert.ok(result.comparison.reasons.includes('NO_PAIRED_COMPARABLE_RUNS'));
  }
});

test('duplicate truth fixture identities invalidate that fixture rather than scoring the first copy', async () => {
  const fixture = {
    fixtureId: 'synthetic-pr-001',
    snapshotId: 'synthetic-pr-001@v1',
    reviewStatus: 'owner-confirmed',
    findings: [],
  };
  const result = await summarizeBenchmark({
    truth: [fixture, { ...fixture }],
    runs: [successfulRun({ findings: [] })],
  });

  assert.equal(result.methods.baseline.scoredRuns, 0);
  assert.equal(result.methods.baseline.precision, null);
  assert.ok(result.failures.some(item => item.code === 'TRUTH_FIXTURE_DUPLICATE'));
});

test('unmatchable findings wait for human adjudication and suppress that run score', async () => {
  const result = await summarizeBenchmark({
    truth: [{
      fixtureId: 'synthetic-pr-001',
      snapshotId: 'synthetic-pr-001@v1',
      reviewStatus: 'owner-confirmed',
      findings: confirmedTruth[0].findings,
    }],
    runs: [successfulRun({
      findings: [{
        adjudication: 'pending',
        findingId: 'MODEL-UNMATCHED-001',
        anchor: { path: 'src/payment.js', startLine: 12 },
        evidence: 'Potential ownership issue; mapping is not yet established.',
        severity: 'high',
      }],
    })],
  });

  assert.equal(result.methods.baseline.scoredRuns, 0);
  assert.equal(result.methods.baseline.precision, null);
  assert.equal(result.methods.baseline.recall, null);
  assert.equal(result.humanReviewRequired.length, 1);
  assert.equal(result.humanReviewRequired[0].runId, 'baseline-001-r1');
});

test('the eight synthetic fixtures expose reviewable proposed truth without claiming Owner confirmation', () => {
  const fixtures = readdirSync(fixturesDirectory)
    .filter(name => /^\d{2}-.+\.json$/.test(name))
    .sort()
    .map(name => JSON.parse(readFileSync(path.join(fixturesDirectory, name), 'utf8')));
  const scenarios = new Set(fixtures.map(fixture => fixture.scenario));

  assert.equal(fixtures.length, 8);
  for (const fixture of fixtures) {
    assert.equal(fixture.reviewStatus, 'pending-owner-confirmation');
    assert.equal(typeof fixture.fixtureId, 'string');
    assert.equal(typeof fixture.snapshotId, 'string');
    assert.ok(Array.isArray(fixture.findings));
    assert.ok(fixture.sources?.base && fixture.sources?.head);
    assert.ok(Object.keys(fixture.sources.base).length > 0);
    assert.ok(Object.keys(fixture.sources.head).length > 0);
    for (const finding of fixture.findings) {
      assert.equal(typeof finding.id, 'string');
      assert.equal(typeof finding.anchor?.path, 'string');
      assert.equal(typeof finding.evidence, 'string');
      assert.equal(typeof finding.severity, 'string');
    }
  }
  for (const scenario of ['deletion', 'unchanged-caller', 'related-test-contract']) {
    const fixture = fixtures.find(item => item.scenario === scenario);
    assert.ok(Array.isArray(fixture.relatedContext), `${scenario} needs concrete unchanged context`);
    assert.ok(fixture.relatedContext.length > 0, `${scenario} needs non-empty unchanged context`);
    assert.ok(fixture.relatedContext.every(item =>
      typeof item.path === 'string' && typeof item.content === 'string' && item.content.length > 0));
  }
  for (const required of [
    'long-function',
    'deletion',
    'rename',
    'unchanged-caller',
    'same-file-split',
    'normal-control',
  ]) assert.ok(scenarios.has(required), `missing required scenario ${required}`);
});

test('a fixture requiring related context is invalid when that context is empty', async () => {
  const fixture = JSON.parse(readFileSync(path.join(fixturesDirectory, '02-deletion.json'), 'utf8'));
  fixture.relatedContext = [];
  const result = await summarizeBenchmark({ truth: [fixture], runs: [] });

  assert.ok(result.failures.some(item =>
    item.fixtureId === fixture.fixtureId && item.code === 'TRUTH_FIXTURE_INVALID'));
});

test('the proposed fixture pack is directly consumable but stays unscored until Owner confirmation', async () => {
  const fixtures = readdirSync(fixturesDirectory)
    .filter(name => /^\d{2}-.+\.json$/.test(name))
    .sort()
    .map(name => JSON.parse(readFileSync(path.join(fixturesDirectory, name), 'utf8')));
  const result = await summarizeBenchmark({ truth: fixtures, runs: [] });

  assert.deepEqual(result.truthReview, {
    ownerConfirmedFixtures: 0,
    pendingOwnerConfirmationFixtures: 8,
  });
  assert.equal(result.humanReviewRequired.length, 8);
  assert.equal(result.methods.baseline.precision, null);
  assert.equal(result.failures.length, 0);
});
