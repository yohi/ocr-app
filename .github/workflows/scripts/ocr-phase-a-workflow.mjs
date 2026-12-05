import { resolvePhaseAMode } from './ocr-phase-a-config.mjs';
import {
  normalizeEvidence,
  projectAuthorizedEvidence,
} from './ocr-review-evidence.mjs';

const FALLBACK_REASONS = new Set([
  'image_unavailable',
  'structural_context_unavailable',
  'internal_context_unavailable',
  'runner_error',
  'docker_unavailable',
  'timeout',
  'output_limit',
  'container_create_failed',
  'total_timeout',
  'snapshot_unavailable',
  'snapshot_partial',
  'index_unavailable',
  'side_unavailable',
  'file_limit',
  'target_blob_unavailable',
  'symbol_inventory_unavailable',
  'symbols_unavailable',
  'evidence_partial',
  'structural_evidence_partial',
]);
const BOUNDARY_REASONS = new Set([
  'cleanup_failed',
  'image_identity_mismatch',
  'isolation_mismatch',
  'isolation_unverified',
  'probe_failed',
  'input_invalid',
  'cli_args_invalid',
  'probe_input_invalid',
  'probe_output_invalid',
  'runner_result_invalid',
]);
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
    downgraded,
  });
}

export function preparePhaseACompilation({
  requestedMode,
  routingMode,
  routingAuthorized,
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

  if (routingMode !== 'enforce' || routingAuthorized !== true) {
    throw failure('PHASE_A_AUTHORIZATION_REQUIRED');
  }
  if (!structuralContext || structuralContext.cleanupComplete !== true) {
    throw failure('PHASE_A_BOUNDARY_FAILURE');
  }
  const structuralReason = structuralContext.reason ?? null;
  const analysisReasons = new Set(
    [
      structuralReason,
      ...Object.values(structuralContext.statusByFile ?? {}).flatMap(fileStatus => [
        fileStatus?.reason,
        ...Object.values(fileStatus?.bySide ?? {}).map(sideStatus => sideStatus?.reason),
      ]),
    ].filter(reason => typeof reason === 'string' && reason.length > 0),
  );
  if (
    [...analysisReasons].some(reason =>
      BOUNDARY_REASONS.has(reason) || !FALLBACK_REASONS.has(reason))
  ) {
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
    !selection ||
    selection.complete !== true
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
  if (projected.evidence.length !== normalizedSymbols.length) {
    throw failure('PHASE_A_EVIDENCE_SCOPE_INVALID');
  }

  return result({
    requestedMode: mode.mode,
    actualMode: 'codegraph',
    analysisStatus: status,
    structuralStatus: status,
    reason: structuralReason ?? 'none',
    evidence: records,
    acceptedEvidenceCount: projected.evidence.length,
    droppedEvidenceCount: projected.denied.length,
  });
}
