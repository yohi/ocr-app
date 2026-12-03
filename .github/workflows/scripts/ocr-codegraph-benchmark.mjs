const METHODS = ['baseline', 'candidate', 'reference'];
const RUN_STATUSES = new Set(['success', 'failed', 'unexecuted']);
const TRUTH_REVIEW_STATUSES = new Set(['owner-confirmed', 'pending-owner-confirmation']);
const SEVERITIES = new Set(['critical', 'major', 'high', 'medium', 'low']);
const CRITICAL_MAJOR_SEVERITIES = new Set(['critical', 'major', 'high']);
const USAGE_FIELDS = [
  'promptBytes',
  'costUsd',
  'inputTokens',
  'outputTokens',
  'modelCalls',
  'retries',
  'rateLimits',
  'elapsedMs',
];

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function validAnchor(anchor) {
  return Boolean(anchor) &&
    nonEmptyString(anchor.path) &&
    Number.isSafeInteger(anchor.startLine) &&
    anchor.startLine > 0 &&
    (anchor.endLine === undefined ||
      (Number.isSafeInteger(anchor.endLine) && anchor.endLine >= anchor.startLine));
}

function numberOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function costOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function safeCode(value) {
  return typeof value === 'string' && /^[A-Z0-9_]{1,128}$/.test(value) ? value : null;
}

function summarizeRunRecord(run) {
  return {
    runId: run.runId,
    fixtureId: run.fixtureId,
    snapshotId: run.snapshotId,
    method: run.method,
    repeat: run.repeat,
    requestedModelId: nonEmptyString(run.requestedModelId) ? run.requestedModelId : null,
    actualAttemptedModelIds: Array.isArray(run.actualAttemptedModelIds)
      ? run.actualAttemptedModelIds.filter(nonEmptyString)
      : [],
    fallbackModelIds: Array.isArray(run.fallbackModelIds)
      ? run.fallbackModelIds.filter(nonEmptyString)
      : [],
    status: RUN_STATUSES.has(run.status) ? run.status : null,
    promptBytes: numberOrNull(run.promptBytes),
    costUsd: costOrNull(run.costUsd),
    inputTokens: numberOrNull(run.inputTokens),
    outputTokens: numberOrNull(run.outputTokens),
    modelCalls: numberOrNull(run.modelCalls),
    retries: numberOrNull(run.retries),
    rateLimits: numberOrNull(run.rateLimits),
    elapsedMs: numberOrNull(run.elapsedMs),
    failureReason: safeCode(run.failureReason),
  };
}

function validateTruthFixture(fixture) {
  if (
    !fixture ||
    !nonEmptyString(fixture.fixtureId) ||
    !nonEmptyString(fixture.snapshotId) ||
    !TRUTH_REVIEW_STATUSES.has(fixture.reviewStatus) ||
    !Array.isArray(fixture.findings)
  ) return false;

  const ids = new Set();
  for (const finding of fixture.findings) {
    if (
      !finding ||
      !nonEmptyString(finding.id) ||
      ids.has(finding.id) ||
      !validAnchor(finding.anchor) ||
      !nonEmptyString(finding.evidence) ||
      !SEVERITIES.has(finding.severity)
    ) return false;
    ids.add(finding.id);
  }
  return true;
}

function emptyMetric() {
  return { total: 0, knownTotal: 0, unknownRuns: 0 };
}

function aggregateMetric(runs, field) {
  let knownTotal = 0;
  let unknownRuns = 0;
  for (const run of runs) {
    const value = run[field];
    if (
      field === 'costUsd'
        ? typeof value === 'number' && Number.isFinite(value) && value >= 0
        : Number.isSafeInteger(value) && value >= 0
    ) knownTotal += value;
    else unknownRuns += 1;
  }
  return {
    total: unknownRuns === 0 ? knownTotal : null,
    knownTotal,
    unknownRuns,
  };
}

function createMethodSummary(runs, truthFixtures, humanReviewRequired) {
  const summary = {
    tp: 0,
    fp: 0,
    fn: 0,
    precision: null,
    recall: null,
    criticalMajorMisses: 0,
    scoredRuns: 0,
    successfulRuns: 0,
    failedRuns: 0,
    unexecutedRuns: 0,
    scoredRunSlots: [],
    runRecords: runs.map(summarizeRunRecord),
    failures: [],
    modelIdentity: {
      requestedModelIds: [],
      actualAttemptedModelIds: [],
      fallbackModelIds: [],
      matchingRuns: 0,
      mismatchedRuns: 0,
      unknownRuns: 0,
    },
    truthReview: {
      ownerConfirmedFixtures: truthFixtures.filter(item => item.reviewStatus === 'owner-confirmed').length,
      pendingOwnerConfirmationFixtures: truthFixtures.filter(item =>
        item.reviewStatus === 'pending-owner-confirmation').length,
    },
    usage: Object.fromEntries(USAGE_FIELDS.map(field => [field, emptyMetric()])),
  };
  const modelIds = summary.modelIdentity;
  const truthByFixture = new Map(truthFixtures.map(fixture => [fixture.fixtureId, fixture]));

  for (const field of USAGE_FIELDS) summary.usage[field] = aggregateMetric(runs, field);

  for (const run of runs) {
    if (nonEmptyString(run.requestedModelId) && !modelIds.requestedModelIds.includes(run.requestedModelId)) {
      modelIds.requestedModelIds.push(run.requestedModelId);
    }
    for (const id of Array.isArray(run.actualAttemptedModelIds) ? run.actualAttemptedModelIds : []) {
      if (nonEmptyString(id) && !modelIds.actualAttemptedModelIds.includes(id)) modelIds.actualAttemptedModelIds.push(id);
    }
    for (const id of Array.isArray(run.fallbackModelIds) ? run.fallbackModelIds : []) {
      if (nonEmptyString(id) && !modelIds.fallbackModelIds.includes(id)) modelIds.fallbackModelIds.push(id);
    }

    if (!RUN_STATUSES.has(run.status)) {
      summary.failedRuns += 1;
      summary.failures.push({ runId: run.runId ?? null, code: 'RUN_STATUS_INVALID' });
      continue;
    }
    if (run.status === 'success') summary.successfulRuns += 1;
    else if (run.status === 'failed') summary.failedRuns += 1;
    else summary.unexecutedRuns += 1;

    const addFailure = code => summary.failures.push({ runId: run.runId ?? null, code });
    if (run.status === 'failed') addFailure('RUN_FAILED');
    if (run.status === 'unexecuted') addFailure('RUN_UNEXECUTED');

    if (!Number.isSafeInteger(run.promptBytes) || run.promptBytes < 0) addFailure('PROMPT_BYTES_UNKNOWN');
    if (costOrNull(run.costUsd) === null) addFailure('COST_UNKNOWN');
    if (
      !Number.isSafeInteger(run.inputTokens) ||
      run.inputTokens < 0 ||
      !Number.isSafeInteger(run.outputTokens) ||
      run.outputTokens < 0
    ) addFailure('TOKEN_USAGE_UNKNOWN');
    if (Number.isSafeInteger(run.rateLimits) && run.rateLimits > 0) addFailure('RATE_LIMITED');

    const fixture = truthByFixture.get(run.fixtureId);
    if (!fixture) {
      addFailure('TRUTH_FIXTURE_MISSING');
      continue;
    }
    if (fixture.reviewStatus !== 'owner-confirmed') {
      addFailure('TRUTH_PENDING_OWNER_CONFIRMATION');
      continue;
    }
    if (run.snapshotId !== fixture.snapshotId) {
      addFailure('SNAPSHOT_ID_MISMATCH');
      continue;
    }

    if (run.status !== 'success') continue;

    const actual = run.actualAttemptedModelIds;
    const fallbacks = run.fallbackModelIds;
    if (
      !nonEmptyString(run.requestedModelId) ||
      !Array.isArray(actual) ||
      actual.length === 0 ||
      actual.some(id => !nonEmptyString(id))
    ) {
      modelIds.unknownRuns += 1;
      addFailure('ACTUAL_MODEL_UNKNOWN');
      continue;
    }
    if (
      !Array.isArray(fallbacks) ||
      fallbacks.some(id => !nonEmptyString(id) || !actual.includes(id))
    ) {
      modelIds.unknownRuns += 1;
      addFailure('MODEL_RECEIPT_INCONSISTENT');
      continue;
    }
    if (actual.some(id => id !== run.requestedModelId) || fallbacks.some(id => id !== run.requestedModelId)) {
      modelIds.mismatchedRuns += 1;
      addFailure('ACTUAL_MODEL_MISMATCH');
      continue;
    }
    modelIds.matchingRuns += 1;

    if (!Array.isArray(run.findings)) {
      addFailure('FINDINGS_INVALID');
      continue;
    }

    const truthIds = new Set(fixture.findings.map(item => item.id));
    const matchedTruthIds = new Set();
    const falsePositiveIds = new Set();
    let adjudicationPending = false;
    for (const [findingIndex, finding] of run.findings.entries()) {
      const queueForReview = reason => {
        adjudicationPending = true;
        addFailure('FINDING_ADJUDICATION_PENDING');
        humanReviewRequired.push({
          runId: run.runId ?? null,
          fixtureId: run.fixtureId,
          findingIndex,
          findingId: nonEmptyString(finding?.findingId) ? finding.findingId : null,
          reason,
        });
      };

      if (finding?.adjudication === 'true_positive') {
        if (
          !nonEmptyString(finding.truthFindingId) ||
          !truthIds.has(finding.truthFindingId) ||
          matchedTruthIds.has(finding.truthFindingId)
        ) {
          queueForReview('TRUTH_MATCH_UNRESOLVED_OR_DUPLICATE');
        } else {
          matchedTruthIds.add(finding.truthFindingId);
        }
      } else if (finding?.adjudication === 'false_positive') {
        if (
          !nonEmptyString(finding.findingId) ||
          falsePositiveIds.has(finding.findingId) ||
          !validAnchor(finding.anchor) ||
          !nonEmptyString(finding.evidence) ||
          !SEVERITIES.has(finding.severity)
        ) {
          queueForReview('FALSE_POSITIVE_ANNOTATION_INCOMPLETE');
        } else {
          falsePositiveIds.add(finding.findingId);
        }
      } else {
        queueForReview('FINDING_REQUIRES_HUMAN_ADJUDICATION');
      }
    }
    if (adjudicationPending) continue;

    const missedTruth = fixture.findings.filter(item => !matchedTruthIds.has(item.id));
    summary.tp += matchedTruthIds.size;
    summary.fp += falsePositiveIds.size;
    summary.fn += missedTruth.length;
    summary.criticalMajorMisses += missedTruth.filter(item =>
      CRITICAL_MAJOR_SEVERITIES.has(item.severity)).length;
    summary.scoredRuns += 1;
    summary.scoredRunSlots.push({
      fixtureId: run.fixtureId,
      snapshotId: run.snapshotId,
      repeat: run.repeat,
    });
  }

  for (const field of ['requestedModelIds', 'actualAttemptedModelIds', 'fallbackModelIds']) {
    modelIds[field].sort();
  }
  if (summary.scoredRuns > 0) {
    summary.precision = summary.tp + summary.fp === 0 ? null : summary.tp / (summary.tp + summary.fp);
    summary.recall = summary.tp + summary.fn === 0 ? null : summary.tp / (summary.tp + summary.fn);
  } else {
    summary.tp = null;
    summary.fp = null;
    summary.fn = null;
    summary.criticalMajorMisses = null;
  }
  return summary;
}

function makeComparison(methods) {
  const baselineModels = methods.baseline.modelIdentity.requestedModelIds;
  const candidateModels = methods.candidate.modelIdentity.requestedModelIds;
  const baselineModel = baselineModels.length === 1 ? baselineModels[0] : null;
  const candidateModel = candidateModels.length === 1 ? candidateModels[0] : null;
  const sameRequestedModel = baselineModel && candidateModel
    ? baselineModel === candidateModel
    : baselineModel === null && candidateModel === null ? null : false;
  const candidateSlots = new Set(methods.candidate.scoredRunSlots.map(slot => JSON.stringify([
    slot.fixtureId,
    slot.snapshotId,
    slot.repeat,
  ])));
  const pairedRunCount = methods.baseline.scoredRunSlots.filter(slot =>
    candidateSlots.has(JSON.stringify([slot.fixtureId, slot.snapshotId, slot.repeat]))).length;
  const reasons = [];
  if (sameRequestedModel === null) reasons.push('REQUESTED_MODEL_UNKNOWN');
  else if (!sameRequestedModel) reasons.push('REQUESTED_MODEL_MISMATCH');
  if (methods.baseline.scoredRuns === 0) reasons.push('BASELINE_HAS_NO_COMPARABLE_SUCCESS');
  if (methods.candidate.scoredRuns === 0) reasons.push('CANDIDATE_HAS_NO_COMPARABLE_SUCCESS');
  if (pairedRunCount === 0) reasons.push('NO_PAIRED_COMPARABLE_RUNS');
  return {
    sameRequestedModel,
    requestedModelId: sameRequestedModel === true ? baselineModel : null,
    pairedRunCount,
    eligible: sameRequestedModel === true && pairedRunCount > 0,
    reasons,
  };
}

export function summarizeBenchmark({ truth, runs } = {}) {
  if (!Array.isArray(truth) || !Array.isArray(runs)) {
    throw new TypeError('BENCHMARK_TRUTH_AND_RUNS_MUST_BE_ARRAYS');
  }

  const failures = [];
  const validTruth = [];
  const truthIdCounts = new Map();
  for (const fixture of truth) {
    if (nonEmptyString(fixture?.fixtureId)) {
      truthIdCounts.set(fixture.fixtureId, (truthIdCounts.get(fixture.fixtureId) ?? 0) + 1);
    }
  }
  for (const fixture of truth) {
    if (!validateTruthFixture(fixture)) {
      failures.push({ fixtureId: fixture?.fixtureId ?? null, code: 'TRUTH_FIXTURE_INVALID' });
      continue;
    }
    if (truthIdCounts.get(fixture.fixtureId) > 1) {
      failures.push({ fixtureId: fixture.fixtureId, code: 'TRUTH_FIXTURE_DUPLICATE' });
      continue;
    }
    validTruth.push(fixture);
  }

  const groupedRuns = Object.fromEntries(METHODS.map(method => [method, []]));
  const humanReviewRequired = validTruth
    .filter(fixture => fixture.reviewStatus === 'pending-owner-confirmation')
    .map(fixture => ({
      kind: 'truth_confirmation',
      fixtureId: fixture.fixtureId,
      findingIds: fixture.findings.map(item => item.id),
    }));
  const runIdCounts = new Map();
  const slotCounts = new Map();
  for (const run of runs) {
    if (nonEmptyString(run?.runId)) runIdCounts.set(run.runId, (runIdCounts.get(run.runId) ?? 0) + 1);
    if (
      nonEmptyString(run?.fixtureId) &&
      METHODS.includes(run?.method) &&
      Number.isSafeInteger(run?.repeat) &&
      run.repeat > 0
    ) {
      const slotKey = JSON.stringify([run.fixtureId, run.method, run.repeat]);
      slotCounts.set(slotKey, (slotCounts.get(slotKey) ?? 0) + 1);
    }
  }
  for (const run of runs) {
    if (!nonEmptyString(run?.runId)) {
      failures.push({ runId: null, code: 'RUN_ID_INVALID' });
      continue;
    }
    if (runIdCounts.get(run.runId) > 1) {
      failures.push({ runId: run.runId, code: 'RUN_ID_DUPLICATE' });
      continue;
    }
    if (
      !nonEmptyString(run.fixtureId) ||
      !nonEmptyString(run.snapshotId) ||
      !Number.isSafeInteger(run.repeat) ||
      run.repeat <= 0
    ) {
      failures.push({ runId: run.runId, code: 'RUN_IDENTITY_INVALID' });
      continue;
    }
    if (!METHODS.includes(run.method)) {
      failures.push({ runId: run.runId, code: 'RUN_METHOD_INVALID' });
      continue;
    }
    if (slotCounts.get(JSON.stringify([run.fixtureId, run.method, run.repeat])) > 1) {
      failures.push({ runId: run.runId, code: 'RUN_SLOT_DUPLICATE' });
      continue;
    }
    groupedRuns[run.method].push(run);
  }
  const methods = Object.fromEntries(METHODS.map(method => [
    method,
    createMethodSummary(groupedRuns[method], validTruth, humanReviewRequired),
  ]));

  return {
    methods,
    comparison: makeComparison(methods),
    truthReview: {
      ownerConfirmedFixtures: validTruth.filter(item => item.reviewStatus === 'owner-confirmed').length,
      pendingOwnerConfirmationFixtures: validTruth.filter(item =>
        item.reviewStatus === 'pending-owner-confirmation').length,
    },
    humanReviewRequired,
    failures,
  };
}
