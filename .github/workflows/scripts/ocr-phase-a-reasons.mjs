// Single source of truth for Phase A structural failure classification.
// Consumers: ocr-phase-a-workflow.mjs (compile-time terminal check) and
// build-structural-context.mjs (boundary-first reason propagation). Keeping
// both sets here avoids duplicating the classification definitions.
export const FALLBACK_REASONS = Object.freeze(new Set([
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
  'no_changed_records',
  'index_unavailable',
  'side_unavailable',
  'file_limit',
  'target_blob_unavailable',
  'symbol_inventory_unavailable',
  'symbols_unavailable',
  'evidence_partial',
  'structural_evidence_partial',
]));

export const BOUNDARY_REASONS = Object.freeze(new Set([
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
]));

/** First boundary-classified reason, else the first fallback reason, else the first unknown reason, else the fallback name. */
export function preferBoundaryReason(candidates, fallbackName = 'evidence_partial') {
  const reasons = (Array.isArray(candidates) ? candidates : [])
    .filter(reason => typeof reason === 'string' && reason.length > 0);
  return reasons.find(reason => BOUNDARY_REASONS.has(reason)) ??
    reasons.find(reason => FALLBACK_REASONS.has(reason)) ??
    reasons[0] ??
    fallbackName;
}
