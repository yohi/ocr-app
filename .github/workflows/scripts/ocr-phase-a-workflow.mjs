import { resolvePhaseAMode } from './ocr-phase-a-config.mjs';
import {
  BOUNDARY_REASONS,
  FALLBACK_REASONS,
} from './ocr-phase-a-reasons.mjs';
import {
  normalizeEvidence,
  projectAuthorizedEvidence,
} from './ocr-review-evidence.mjs';
import {
  compileReviewBatches,
  validateBatchPlan,
} from './ocr-review-context-compiler.mjs';

const STATUS_VALUES = new Set(['complete', 'partial', 'unavailable']);

function failure(code) {
  return new Error(code);
}

function result({
  requestedMode,
  actualMode,
  analysisStatus,
  structuralStatus,
  reason,
  evidence = [],
  acceptedEvidenceCount = 0,
  droppedEvidenceCount = 0,
  notAdoptableEvidenceCount = 0,
  downgraded = false,
}) {
  return Object.freeze({
    requestedMode,
    actualMode,
    analysisStatus,
    structuralStatus,
    reason,
    evidence,
    acceptedEvidenceCount,
    droppedEvidenceCount,
    notAdoptableEvidenceCount,
    downgraded,
  });
}

function hasBoundaryFailure(structuralContext) {
  const analysisReasons = new Set(
    [
      structuralContext.reason ?? null,
      ...Object.values(structuralContext.statusByFile ?? {}).flatMap(fileStatus => [
        fileStatus?.reason,
        ...Object.values(fileStatus?.bySide ?? {}).map(sideStatus => sideStatus?.reason),
      ]),
    ].filter(reason => typeof reason === 'string' && reason.length > 0),
  );
  return [...analysisReasons].some(reason =>
    BOUNDARY_REASONS.has(reason) || !FALLBACK_REASONS.has(reason),
  );
}

function selectAuthorizedSymbols(evidence, dispositions) {
  return evidence
    .map((item, index) => [item, index])
    .filter(([item, index]) =>
      item.kind === 'symbol' && dispositions[index] === 'AUTHORIZED',
    );
}

function selectEvidenceRecords(records, evidence, dispositions, adoptedOwners) {
  return records.filter((_, index) => {
    if (dispositions[index] === 'AUTHORIZED') return true;
    const item = evidence[index];
    return item.kind === 'relation' &&
      adoptedOwners.has(evidenceOwnerKey(item));
  });
}

export function phaseAAttemptOptions({
  actualMode,
  batch,
  repoIdentity,
  snapshots,
  sourceManifestSha256,
  onAttemptReceipt,
}) {
  if (actualMode !== 'codegraph') return { onAttemptReceipt };
  return {
    phaseAAttempt: {
      repoIdentity,
      snapshots,
      destination: 'antigravity',
      sourceManifestSha256,
      batchId: batch.id,
      prompt: batch.prompt,
      promptBytes: batch.promptBytes,
      promptSha256: batch.promptSha256,
    },
    onPhaseAAttemptReceipt: onAttemptReceipt,
  };
}

export function preparePhaseACompilation({
  requestedMode,
  routingMode,
  routingAuthorized,
  decisionLlmEnabled,
  reviewModelRoutingEnabled = false,
  routingPrepared,
  context,
  structuralContext,
} = {}) {
  const mode = resolvePhaseAMode(requestedMode);
  if (!mode.valid) throw failure(mode.reason);
  if (mode.mode === 'off') {
    return result({
      requestedMode: mode.mode,
      actualMode: 'legacy',
      analysisStatus: 'skipped',
      structuralStatus: 'skipped',
      reason: 'disabled',
    });
  }

  // Preparation allows local compilation only. The Host still revalidates the
  // run-bound route and authorizes each model attempt before source egress.
  const enforceAuthorized = routingMode === 'enforce' && routingAuthorized === true;
  const offModeRoutingPrepared = routingMode === 'off'
    && (decisionLlmEnabled === true || reviewModelRoutingEnabled === true) && routingPrepared === true;
  if (!enforceAuthorized && !offModeRoutingPrepared) {
    throw failure('PHASE_A_AUTHORIZATION_REQUIRED');
  }
  if (structuralContext?.cleanupComplete !== true) {
    throw failure('PHASE_A_BOUNDARY_FAILURE');
  }
  const structuralReason = structuralContext.reason ?? null;
  if (hasBoundaryFailure(structuralContext)) {
    throw failure('PHASE_A_BOUNDARY_FAILURE');
  }

  const status = STATUS_VALUES.has(structuralContext.status)
    ? structuralContext.status
    : 'unavailable';
  if (structuralContext.available !== true) {
    return result({
      requestedMode: mode.mode,
      actualMode: 'legacy',
      analysisStatus: status,
      structuralStatus: status,
      reason: structuralReason ?? 'analysis_unavailable',
      downgraded: true,
    });
  }

  const records = structuralContext.evidenceRecords;
  const snapshots = context?.internalContext?.snapshots;
  const selection = context?.internalContext?.verifiedSelection;
  const expectedSymbols = Array.isArray(records)
    ? records.filter(item => item?.kind === 'symbol').length
    : -1;
  if (
    !Array.isArray(records) ||
    expectedSymbols <= 0 ||
    !snapshots ||
    selection?.complete !== true
  ) throw failure('PHASE_A_EVIDENCE_IDENTITY_INVALID');

  const normalized = normalizeEvidence({ records, snapshots });
  if (normalized.issues.length > 0) throw failure('PHASE_A_EVIDENCE_IDENTITY_INVALID');
  const normalizedSymbols = normalized.evidence.filter(item => item.kind === 'symbol');
  if (normalizedSymbols.length !== expectedSymbols) {
    throw failure('PHASE_A_EVIDENCE_IDENTITY_INVALID');
  }

  const projected = projectAuthorizedEvidence({
    evidence: normalized.evidence,
    legacyScope: context.legacyContext,
    verifiedSelection: selection,
    changeRecords: context.internalContext.records,
    snapshots,
    mode: 'real',
  });
  // Classification decides the outcome: verified security failures stay
  // terminal, not-adoptable symbol claims are safely discarded, and whatever
  // remains authorizes CodeGraph-enhanced review. The not-adopted regions keep
  // their Legacy coverage, so a fully non-adoptable result degrades to the
  // standalone Legacy route instead of stopping the review.
  const securityDeniedCount = projected.dispositions
    .filter(disposition => disposition === 'SECURITY_FAILURE').length;
  if (securityDeniedCount > 0) {
    throw failure('PHASE_A_EVIDENCE_SCOPE_INVALID');
  }
  assertRecordItemAlignment(records, normalized.evidence);
  const notAdoptableEvidenceCount = projected.dispositions
    .filter(disposition => disposition === 'NOT_ADOPTABLE').length;
  const authorizedSymbols = selectAuthorizedSymbols(normalized.evidence, projected.dispositions);
  if (authorizedSymbols.length === 0) {
    return result({
      requestedMode: mode.mode,
      actualMode: 'legacy',
      analysisStatus: status,
      structuralStatus: status,
      reason: 'no_adoptable_structural_evidence',
      downgraded: true,
      notAdoptableEvidenceCount,
    });
  }
  const adoptedOwners = new Set(authorizedSymbols.map(([item]) => evidenceOwnerKey(item)));
  const evidenceRecords = selectEvidenceRecords(
    records,
    normalized.evidence,
    projected.dispositions,
    adoptedOwners,
  );

  return result({
    requestedMode: mode.mode,
    actualMode: 'codegraph',
    analysisStatus: status,
    structuralStatus: status,
    reason: structuralReason ?? 'none',
    evidence: evidenceRecords,
    acceptedEvidenceCount: evidenceRecords.length,
    droppedEvidenceCount: records.length - evidenceRecords.length,
    notAdoptableEvidenceCount,
  });
}

/**
 * Shared workflow boundary for Phase A preparation and batch-plan validation.
 * Errors propagate to the caller, whose workflow catch marks the review failed.
 */
export function preparePhaseAHostReview({
  requestedMode,
  routingMode,
  routingAuthorized,
  decisionLlmEnabled,
  reviewModelRoutingEnabled = false,
  routingPrepared,
  context,
  structuralContext,
  limits,
  prNumber,
} = {}) {
  const phaseACompilation = preparePhaseACompilation({
    requestedMode,
    routingMode,
    routingAuthorized,
    decisionLlmEnabled,
    reviewModelRoutingEnabled,
    routingPrepared,
    context,
    structuralContext,
  });
  const evidence = phaseACompilation.evidence;
  const compiledPlan = compileReviewBatches({
    context,
    evidence,
    limits,
    prNumber,
  });
  const planValidation = validateBatchPlan({
    context,
    batches: compiledPlan.batches,
    evidence,
    limits,
    prNumber,
  });
  if (!compiledPlan.coverage.complete || !planValidation.complete) {
    throw failure('BATCH_PLAN_INVALID');
  }
  return Object.freeze({
    phaseACompilation,
    evidence,
    compiledPlan,
    planValidation,
  });
}

function assertRecordItemAlignment(records, items) {
  if (!Array.isArray(records) || records.length !== items.length) {
    throw failure('PHASE_A_EVIDENCE_IDENTITY_INVALID');
  }
}

function evidenceOwnerKey(item) {
  return [
    item.snapshot.side,
    item.snapshot.commitSha,
    item.location.path,
    item.location.startLine,
    item.location.endLine,
    item.symbol.name,
  ].join('\0');
}
