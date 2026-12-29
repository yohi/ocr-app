import { assertRunBindingValid, assertSerializedRunBindingMatches, assertRunBindingEquals, assertReviewConcurrency } from './ocr-run-binding.mjs';
import { validateRoutingAudit, validateRoutingDecisionRecord, validateRoutingAttempts, assertAuditProtocol } from './ocr-routing-audit.mjs';
import { capResolvedModels, resolveCertifiedModels } from './validate-review-model-catalog.mjs';

const result = reason => ({ authorized: false, reason });
const APPROVAL_REF = /^[A-Za-z0-9_.:/-]+$/;

const tierRank = { fast: 1, deep: 2 };
function validateRecords(decisionRecord, finalAudit) {
  validateRoutingDecisionRecord(decisionRecord);
  validateRoutingAudit(finalAudit);
  const sharedFields = [
    ['workflow_run_id', 'workflow_run_id'], ['run_attempt', 'run_attempt'], ['head_sha', 'head_sha'], ['effective_mode', 'effective_mode'],
    ['decision_status', 'decision_status'], ['egress_status', 'egress_status'], ['classification_status', 'classification_status'], ['risk_floor', 'risk_floor'],
    ['selected_strategy', 'selected_strategy'], ['proposed_strategy', 'proposed_strategy'], ['policy_version', 'policy_version'],
    ['feature_schema_version', 'feature_schema_version'], ['decision_state_version', 'decision_state_version'], ['model_catalog_version', 'model_catalog_version'],
  ];
  if (sharedFields.some(([decisionKey, auditKey]) => decisionRecord[decisionKey] !== finalAudit[auditKey])) throw new Error('AUDIT_SCHEMA_INVALID');
}
function certifiedModelIds(catalog) {
  if (!Array.isArray(catalog?.models)) return [];
  return catalog.models.filter(model => model?.certification_status === 'certified' && typeof model.model_id === 'string').map(model => model.model_id);
}

export function evaluatePublishEligibility({ mode, expectedBinding, decisionRecord, finalAudit, delivery, checkRunId, startupAuthorization, headSha, selectedRoute, attempts, certifiedBundle, expectedConcurrency = 1 }) {
  if (mode !== 'enforce') return result('NOT_ENFORCE_MODE');
  if (startupAuthorization?.authorized !== true || !Array.isArray(startupAuthorization.approvalRefs)
    || startupAuthorization.approvalRefs.some(ref => typeof ref !== 'string' || !APPROVAL_REF.test(ref))) return result('ROUTING_ACTIVATION_DENIED');
  try { assertRunBindingValid(expectedBinding); } catch { return result('RUN_BINDING_INVALID'); }
  if (headSha !== expectedBinding.headSha) return result('HEAD_MISMATCH');
  try { validateRecords(decisionRecord, finalAudit); } catch { return result('AUDIT_INCOMPLETE'); }
  if (expectedBinding.mode !== mode) return result('RUN_BINDING_MISMATCH');
  try {
    assertSerializedRunBindingMatches(expectedBinding, decisionRecord);
    assertSerializedRunBindingMatches(expectedBinding, finalAudit);
    assertRunBindingEquals(expectedBinding, { workflowRunId: decisionRecord.workflow_run_id, runAttempt: decisionRecord.run_attempt,
      headSha: decisionRecord.head_sha, mode: decisionRecord.effective_mode,
      decisionLlmEnabled: decisionRecord.decision_llm_enabled });
    assertRunBindingEquals(expectedBinding, { workflowRunId: finalAudit.workflow_run_id, runAttempt: finalAudit.run_attempt,
      headSha: finalAudit.head_sha, mode: finalAudit.effective_mode,
      decisionLlmEnabled: finalAudit.decision_llm_enabled });
  } catch { return result('RUN_BINDING_MISMATCH'); }
  try {
    assertReviewConcurrency(expectedBinding, expectedConcurrency);
    assertAuditProtocol(attempts, expectedConcurrency);
  } catch { return result('ROUTE_ATTEMPT_MISMATCH'); }
  if (finalAudit.audit_status !== 'sealed') return result('AUDIT_NOT_SEALED');
  const emptyReview = decisionRecord.reviewable_file_count === 0;
  if (!emptyReview) {
    const selectedStrategyRank = tierRank[selectedRoute?.selected_strategy];
    const riskFloorRank = tierRank[decisionRecord.risk_floor];
    if (!selectedStrategyRank || !riskFloorRank || selectedStrategyRank < riskFloorRank
      || decisionRecord.selected_strategy !== selectedRoute.selected_strategy
      || (selectedRoute.strategy_ceiling !== undefined &&
        (selectedRoute.strategy_ceiling !== decisionRecord.risk_floor ||
          selectedRoute.risk_floor !== decisionRecord.risk_floor))) return result('ROUTING_ACTIVATION_DENIED');
  }
  if (finalAudit.review_validation_status !== 'passed') return result('REVIEW_VALIDATION_FAILED');
  if (finalAudit.head_validation_status !== 'passed') return result('HEAD_VALIDATION_FAILED');
  if (finalAudit.review_scope_gap) return result('REVIEW_SCOPE_GAP_BLOCKED');
  if (decisionRecord.egress_status === 'allowed') {
    const approvalRef = finalAudit.owner_approval_ref;
    if (typeof approvalRef !== 'string' || approvalRef.length === 0 || approvalRef.length > 128 || !APPROVAL_REF.test(approvalRef)) return result('EGRESS_NOT_APPROVED');
  }
  if (emptyReview) {
    if (!Array.isArray(attempts) || attempts.length !== 0 || finalAudit.executed_review_model !== null
      || finalAudit.attempted_review_models.length !== 0 || finalAudit.host_success_model !== null
      || selectedRoute?.selected_model_id !== null || selectedRoute?.fallback_models?.length !== 0) return result('AUDIT_INCOMPLETE');
  } else {
    let validation;
    try {
      validation = validateRoutingAttempts({ attempts, selectedRoute, certifiedBundle, expectedConcurrency,
        requirePinnedCertification: expectedBinding.mode === 'off'
          && (expectedBinding.decisionLlmEnabled === true || expectedBinding.reviewModelRoutingEnabled === true) });
    }
    catch { return result('ROUTE_ATTEMPT_MISMATCH'); }
    const successModels = validation.successModels ?? (validation.successModel ? [validation.successModel] : []);
    if (successModels.length === 0) return result('ROUTE_ATTEMPT_MISMATCH');
    const primary = selectedRoute.selected_model_id;
    const successModel = successModels[0];
    if (successModels.some(model => model !== primary && !selectedRoute.fallback_models.includes(model))) {
      return result('ROUTE_ATTEMPT_MISMATCH');
    }
    if (successModels.some(model => model !== primary)
      && !attempts.some(event => event.event === 'attempt_completed' && event.model === primary && event.result !== 'host_validated_success')) {
      return result('ROUTE_ATTEMPT_MISMATCH');
    }
    const catalogModels = certifiedBundle?.catalog?.models;
    const certified = certifiedModelIds(certifiedBundle?.catalog);
    const availableModels = certifiedBundle?.evidence?.cli_available_models;
    const successEntry = catalogModels?.find(model => model.model_id === successModel && model.certification_status === 'certified');
    const requiredTier = selectedRoute.selected_strategy ?? decisionRecord.risk_floor;
    const auditSuccess = successModels.length === 1
      ? finalAudit.executed_review_model === successModel && finalAudit.host_success_model === successModel
      : (finalAudit.executed_review_model === null || successModels.includes(finalAudit.executed_review_model))
        && finalAudit.host_success_model === finalAudit.executed_review_model
        && finalAudit.review_quality_measured === true;
    if (!successModels.every(model => certified.includes(model) && Array.isArray(availableModels) && availableModels.includes(model))
      || !auditSuccess || finalAudit.selected_review_model !== primary
      || !successEntry || !tierRank[successEntry.capability_tier] || tierRank[successEntry.capability_tier] < tierRank[requiredTier]
      || tierRank[successEntry.capability_tier] < tierRank[decisionRecord.risk_floor]) return result('MODEL_NOT_CERTIFIED');
    const evidence = certifiedBundle?.evidence;
    let canonicalRoute;
    try {
      const resolved = resolveCertifiedModels(certifiedBundle?.catalog, selectedRoute.selected_strategy, {
        verifiedCertificationRefs: evidence?.verifiedCertificationRefs ?? evidence?.certification_refs,
        cliAvailableModels: evidence?.cliAvailableModels ?? evidence?.cli_available_models,
      });
      canonicalRoute = capResolvedModels(certifiedBundle?.catalog, resolved,
        selectedRoute.selected_strategy, selectedRoute.strategy_ceiling);
    } catch {
      return result('ROUTE_ATTEMPT_MISMATCH');
    }
    if (selectedRoute.selected_model_id !== canonicalRoute.primaryModelId
      || !Array.isArray(selectedRoute.fallback_models)
      || selectedRoute.fallback_models.length !== canonicalRoute.allowedFallbackModels.length
      || selectedRoute.fallback_models.some((model, index) => model !== canonicalRoute.allowedFallbackModels[index])) {
      return result('ROUTE_ATTEMPT_MISMATCH');
    }
  }
  if (delivery?.outcome !== 'success') return result('ARTIFACT_UPLOAD_FAILED');
  if (typeof delivery.artifactId !== 'string' || delivery.artifactId.length === 0) return result('MISSING_ARTIFACT_ID');
  if (delivery.runId !== expectedBinding.workflowRunId || delivery.runAttempt !== expectedBinding.runAttempt) return result('RUN_BINDING_MISMATCH');
  if (typeof checkRunId !== 'string' || checkRunId.length === 0) return result('CHECK_RUN_MISSING');
  return { authorized: true, reason: 'PUBLISH_AUTHORIZED' };
}
