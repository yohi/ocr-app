import { capResolvedModels, resolveCertifiedModels, resolvePinnedModels } from './validate-review-model-catalog.mjs';
import { assertRunBindingValid } from './ocr-run-binding.mjs';

const RANK = Object.freeze({ fast: 0, deep: 1 });
const MIN_CHOICE_PROBABILITY = 0.65;
const MIN_PROBABILITY_MARGIN = 0.15;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const DECISION_STATUS = Object.freeze({
  available: 'succeeded', unavailable: 'unavailable', invalid: 'invalid_response',
  egressDenied: 'egress_denied', notRequested: 'not_requested',
  disabled: 'disabled', deterministicSkip: 'deterministic_skip',
});

function assertMode(mode, runBinding, decisionLlmEnabled, reviewModelRoutingEnabled) {
  if (mode === 'off' && decisionLlmEnabled !== true && reviewModelRoutingEnabled !== true) throw new Error('routing_disabled');
  if (mode !== 'off' && mode !== 'shadow' && mode !== 'enforce') throw new Error('routing_mode_invalid');
  try {
    assertRunBindingValid(runBinding);
  } catch {
    throw new Error('run_binding_invalid');
  }
  if (runBinding.mode !== mode || (runBinding.decisionLlmEnabled ?? false) !== decisionLlmEnabled
    || (runBinding.reviewModelRoutingEnabled ?? false) !== reviewModelRoutingEnabled) throw new Error('run_binding_mismatch');
}

function localFloor(features) {
  const floor = features?.risk_floor;
  if (floor === 'fast' || floor === 'deep') return floor;
  throw new Error('review_model_unavailable');
}

function normalizedDecision(decision) {
  if (decision?.status === 'decision_unavailable') return { status: DECISION_STATUS.unavailable };
  if (decision?.status === 'invalid_response') return { status: DECISION_STATUS.invalid };
  if (decision?.status === DECISION_STATUS.egressDenied) return { status: DECISION_STATUS.egressDenied };
  if (decision?.status === DECISION_STATUS.notRequested) return { status: DECISION_STATUS.notRequested };
  if (decision?.status === DECISION_STATUS.disabled) return { status: DECISION_STATUS.disabled };
  if (decision?.status === DECISION_STATUS.deterministicSkip) return { status: DECISION_STATUS.deterministicSkip };
  if (decision?.status !== 'decision_available' || !['fast', 'deep'].includes(decision.choice)) {
    return { status: DECISION_STATUS.invalid };
  }
  const probabilities = decision.probabilities;
  if (!probabilities || !['fast', 'deep'].every(key =>
    typeof probabilities[key] === 'number' && Number.isFinite(probabilities[key]) && probabilities[key] >= 0 && probabilities[key] <= 1,
  ) || Math.abs(probabilities.fast + probabilities.deep - 1) > 0.01) {
    return { status: DECISION_STATUS.invalid };
  }
  return { status: DECISION_STATUS.available, choice: decision.choice, probabilities };
}

function strategyFor(floor, decision) {
  if (decision.status !== DECISION_STATUS.available) {
    return { strategy: floor, source: 'deterministic_fallback' };
  }

  const probability = decision.probabilities[decision.choice];
  const margin = Math.abs(decision.probabilities.fast - decision.probabilities.deep);
  if (probability < MIN_CHOICE_PROBABILITY || margin < MIN_PROBABILITY_MARGIN) {
    return { strategy: floor, source: 'deterministic_fallback' };
  }

  const strategy = RANK[decision.choice] < RANK[floor] ? floor : decision.choice;
  return { strategy, source: strategy === decision.choice ? 'model_decision' : 'deterministic_fallback' };
}

function catalogProposal(catalog, strategy) {
  const modelId = catalog?.strategies?.[strategy]?.preferred_model_id;
  return typeof modelId === 'string' && modelId.length <= 128 && MODEL_ID.test(modelId) ? modelId : null;
}

function boundedRoute(route) {
  if (JSON.stringify(route).length > 4096) throw new Error('review_model_unavailable');
  return route;
}

function result({ mode, strategy, source, decisionProposal, riskFloor, strategyCeiling, decisionStatus, certifiedCatalog }) {
  const catalog = certifiedCatalog?.catalog ?? certifiedCatalog;
  const evidence = certifiedCatalog?.evidence ?? {};
  if (mode === 'shadow') {
    return boundedRoute({
      selectedStrategy: null,
      proposedStrategy: strategy,
      decisionProposal,
      riskFloor,
      strategyCeiling,
      selectedReviewModel: null,
      proposedReviewModel: catalogProposal(catalog, strategy),
      fallbackModels: [],
      routeSource: source,
      decisionStatus,
      humanAttention: false,
    });
  }

  let resolved;
  try {
    const baseResolved = mode === 'off'
      ? resolvePinnedModels(catalog, strategy, evidence)
      : resolveCertifiedModels(catalog, strategy, evidence);
    resolved = capResolvedModels(catalog, baseResolved, strategy, strategyCeiling);
  } catch {
    throw new Error('review_model_unavailable');
  }
  const route = {
    selectedStrategy: strategy,
    proposedStrategy: strategy,
    decisionProposal,
    riskFloor,
    strategyCeiling,
    selectedReviewModel: resolved.primaryModelId,
    proposedReviewModel: resolved.primaryModelId,
    fallbackModels: resolved.allowedFallbackModels,
    routeSource: source,
    decisionStatus,
    humanAttention: false,
  };
  return boundedRoute(route);
}

export function selectReviewRoute({ mode, decisionLlmEnabled = false, reviewModelRoutingEnabled = false,
  features, decision, certifiedCatalog, runBinding }) {
  assertMode(mode, runBinding, decisionLlmEnabled, reviewModelRoutingEnabled);
  if (features?.reviewable_file_count === 0) {
    return {
      selectedStrategy: null,
      proposedStrategy: null,
      decisionProposal: null,
      riskFloor: null,
      strategyCeiling: null,
      selectedReviewModel: null,
      proposedReviewModel: null,
      fallbackModels: [],
      routeSource: 'not_requested',
      decisionStatus: DECISION_STATUS.notRequested,
      humanAttention: false,
    };
  }

  const riskFloor = localFloor(features);
  const normalized = normalizedDecision(decision);
  const candidate = strategyFor(riskFloor, normalized);
  const strategyCeiling = riskFloor;
  const strategy = RANK[candidate.strategy] > RANK[strategyCeiling]
    ? strategyCeiling
    : candidate.strategy;
  const source = strategy === candidate.strategy ? candidate.source : 'deterministic_fallback';
  const decisionProposal = normalized.status === DECISION_STATUS.available ? normalized.choice : null;

  return result({
    mode,
    strategy,
    source,
    decisionProposal,
    riskFloor,
    strategyCeiling,
    decisionStatus: normalized.status,
    certifiedCatalog,
  });
}
