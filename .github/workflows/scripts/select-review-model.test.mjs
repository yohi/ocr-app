import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { selectReviewRoute } from './select-review-model.mjs';

const pendingCatalog = JSON.parse(readFileSync(new URL('../config/review-model-catalog.json', import.meta.url), 'utf8'));
const readConfig = name => readFileSync(new URL('../config/' + name, import.meta.url));
const pinnedIndex = JSON.parse(readConfig('review-certification-index.json'));
const pinnedInventory = JSON.parse(readConfig(pinnedIndex.cli_inventory.path));
const certifiedCatalog = structuredClone(pendingCatalog);
certifiedCatalog.models = certifiedCatalog.models.map(model => ({
  ...model,
  certification_status: 'certified',
  certification_reference: `sha256:${'a'.repeat(64)}`,
}));

const evidence = {
  verifiedCertificationRefs: certifiedCatalog.models.map(model => ({
    certification_reference: model.certification_reference,
    model_id: model.model_id,
    capability_tier: model.capability_tier,
    catalog_version: model.catalog_version,
  })),
  cliAvailableModels: certifiedCatalog.models.map(model => model.model_id),
};
const certifiedBundle = { catalog: certifiedCatalog, evidence };
const features = { risk_floor: 'fast' };
const runBinding = { workflowRunId: '123', runAttempt: 1, headSha: 'a'.repeat(40), mode: 'enforce' };
const confidentFast = { status: 'decision_available', choice: 'fast', probabilities: { fast: 0.8, deep: 0.2 }, confidence: 0.8 };
const deepResult = { status: 'decision_available', choice: 'deep', probabilities: { fast: 0.2, deep: 0.8 }, confidence: 0.8 };
const select = (overrides = {}) => selectReviewRoute({
  mode: 'enforce', features, decision: confidentFast, certifiedCatalog: certifiedBundle, runBinding,
  ...overrides,
});

test('a deep local risk floor cannot be downgraded by a confident fast decision', () => {
  const result = select({ features: { risk_floor: 'deep' } });
  assert.equal(result.selectedStrategy, 'deep');
  assert.equal(result.selectedReviewModel, certifiedCatalog.strategies.deep.preferred_model_id);
});

test('low choice probability stays within the fast risk floor', () => {
  const result = select({ decision: { ...confidentFast, probabilities: { fast: 0.64, deep: 0.36 } } });
  assert.equal(result.selectedStrategy, 'fast');
});

test('a weak probability margin stays within the fast risk floor', () => {
  const result = select({ decision: { ...confidentFast, probabilities: { fast: 0.57, deep: 0.43 } } });
  assert.equal(result.selectedStrategy, 'fast');
});

test('invalid decision uses the local risk floor', () => {
  const result = select({ features: { risk_floor: 'fast' }, decision: { status: 'invalid_response' } });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.routeSource, 'deterministic_fallback');
  assert.equal(result.decisionStatus, 'invalid_response');
});

test('HTTP 429 unavailable decision uses the local risk floor without raw error text', () => {
  const result = select({ decision: { status: 'decision_unavailable', reason: '429 private provider response' } });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.routeSource, 'deterministic_fallback');
  assert.equal(result.decisionStatus, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /429|private provider/);
});

test('missing-key decision uses the local risk floor', () => {
  const result = select({ decision: { status: 'decision_unavailable', reason: 'missing_api_key' } });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.decisionStatus, 'unavailable');
});

test('egress denial retains its decision status while using the local risk floor', () => {
  const result = select({ decision: { status: 'egress_denied' } });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.decisionStatus, 'egress_denied');
});

test('not-requested decision status is preserved when features skip the Decision request', () => {
  const result = select({ decision: { status: 'not_requested' } });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.decisionStatus, 'not_requested');
});

test('docs-only local fast floor can select fast', () => {
  const result = select({ features: { risk_floor: 'fast' }, decision: confidentFast });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.selectedReviewModel, certifiedCatalog.strategies.fast.preferred_model_id);
});

test('enforce rejects uncertified requested deep models without downgrading to fast', () => {
  assert.throws(() => select({
    features: { risk_floor: 'deep' }, decision: deepResult, certifiedCatalog: { catalog: pendingCatalog, evidence },
  }), error => error.message === 'review_model_unavailable');
});

test('enforce rejects the real pending plain catalog without leaking a raw validation error', () => {
  assert.throws(() => select({
    features: { risk_floor: 'deep' }, decision: deepResult, certifiedCatalog: pendingCatalog,
  }), error => error.message === 'review_model_unavailable');
});

test('shadow proposes a strategy with pending catalog but selects no Host model or fallback', () => {
  const result = select({ mode: 'shadow', decision: deepResult, certifiedCatalog: pendingCatalog,
    runBinding: { ...runBinding, mode: 'shadow' } });
  assert.equal(result.selectedStrategy, null);
  assert.equal(result.selectedReviewModel, null);
  assert.deepEqual(result.fallbackModels, []);
  assert.equal(result.proposedStrategy, 'fast');
  assert.equal(result.proposedReviewModel, pendingCatalog.strategies.fast.preferred_model_id);
});

test('enforce returns an explicit empty fallback list when the certified primary has no fallback', () => {
  const noFallbackCatalog = structuredClone(certifiedCatalog);
  const deepPrimaryId = noFallbackCatalog.strategies.deep.preferred_model_id;
  noFallbackCatalog.models.find(model => model.model_id === deepPrimaryId).allowed_fallbacks = [];
  const noFallbackEvidence = {
    verifiedCertificationRefs: noFallbackCatalog.models.map(model => ({
      certification_reference: model.certification_reference,
      model_id: model.model_id,
      capability_tier: model.capability_tier,
      catalog_version: model.catalog_version,
    })),
    cliAvailableModels: noFallbackCatalog.models.map(model => model.model_id),
  };
  const result = select({ decision: deepResult, certifiedCatalog: { catalog: noFallbackCatalog, evidence: noFallbackEvidence } });
  assert.deepEqual(result.fallbackModels, []);
  assert.equal(Object.hasOwn(result, 'fallbackModels'), true);
});

test('enforce returns only the certified primary model allowed by its fallback policy', () => {
  const result = select();
  assert.equal(result.selectedReviewModel, certifiedCatalog.strategies.fast.preferred_model_id);
  assert.deepEqual(result.fallbackModels, certifiedCatalog.models[0].allowed_fallbacks.filter(modelId => certifiedCatalog.models.find(entry => entry.model_id === modelId)?.capability_tier === 'fast'));
});

test('no reviewable files returns a not-requested route without selecting a model', () => {
  const result = select({ features: { risk_floor: 'deep', reviewable_file_count: 0 } });
  assert.equal(result.selectedStrategy, null);
  assert.equal(result.proposedStrategy, null);
  assert.equal(result.selectedReviewModel, null);
  assert.equal(result.proposedReviewModel, null);
  assert.deepEqual(result.fallbackModels, []);
  assert.equal(result.routeSource, 'not_requested');
  assert.equal(result.decisionStatus, 'not_requested');
});

test('unknown mode fails closed', () => {
  assert.throws(() => select({ mode: 'observe' }), /routing_mode_invalid/);
});

test('off mode is rejected rather than invoking this workflow resolver', () => {
  assert.throws(() => select({ mode: 'off' }), /routing_disabled/);
});

test('off mode applies a valid decision only with the bound decision LLM opt-in', () => {
  const optedInBinding = { ...runBinding, mode: 'off', decisionLlmEnabled: true };
  const pinned = { catalog: pendingCatalog, evidence: {
    cliAvailableModels: pinnedInventory.models,
    index: pinnedIndex,
    revokedRefs: [],
    inventorySha256: pinnedIndex.cli_inventory.sha256,
    cliBinarySha256: pinnedInventory.cli_binary_sha256,
    readEvidence: readConfig,
  } };
  const result = select({ mode: 'off', decisionLlmEnabled: true, runBinding: optedInBinding,
    features: { risk_floor: 'deep' }, decision: deepResult, certifiedCatalog: pinned });
  assert.equal(result.selectedStrategy, 'deep');
  assert.equal(result.selectedReviewModel, pendingCatalog.strategies.deep.preferred_model_id);
  assert.throws(() => select({ mode: 'off', decisionLlmEnabled: false, runBinding: optedInBinding }), /routing_disabled/);
  const primaryReference = pendingCatalog.models.find(model =>
    model.model_id === pendingCatalog.strategies.deep.preferred_model_id).certification_reference;
  const primaryApproval = pinnedIndex.certifications.find(entry =>
    `sha256:${entry.sha256}` === primaryReference).approval_ref;
  assert.throws(() => select({ mode: 'off', decisionLlmEnabled: true, runBinding: optedInBinding,
    features: { risk_floor: 'deep' }, decision: deepResult,
    certifiedCatalog: { ...pinned, evidence: { ...pinned.evidence, revokedRefs: [primaryApproval] } },
  }), /review_model_unavailable/);
});

test('off mode applies deterministic routing with Decision LLM disabled when separately bound as enabled', () => {
  const routingBinding = { ...runBinding, mode: 'off', decisionLlmEnabled: false, reviewModelRoutingEnabled: true };
  const pinned = { catalog: pendingCatalog, evidence: {
    cliAvailableModels: pinnedInventory.models,
    index: pinnedIndex,
    revokedRefs: [],
    inventorySha256: pinnedIndex.cli_inventory.sha256,
    cliBinarySha256: pinnedInventory.cli_binary_sha256,
    readEvidence: readConfig,
  } };
  const result = select({
    mode: 'off',
    decisionLlmEnabled: false,
    reviewModelRoutingEnabled: true,
    runBinding: routingBinding,
    features: { risk_floor: 'deep' },
    decision: { status: 'deterministic_skip' },
    certifiedCatalog: pinned,
  });
  assert.equal(result.selectedStrategy, 'deep');
  assert.equal(result.selectedReviewModel, pendingCatalog.strategies.deep.preferred_model_id);
  assert.equal(result.decisionStatus, 'deterministic_skip');
});

test('returned route strings reject newline injection and model IDs are bounded', () => {
  const malicious = structuredClone(certifiedCatalog);
  malicious.strategies.fast.preferred_model_id = `model\nGITHUB_OUTPUT=evil`;
  malicious.models[0].model_id = malicious.strategies.fast.preferred_model_id;
  assert.throws(() => select({ certifiedCatalog: { catalog: malicious, evidence } }), error => error.message === 'review_model_unavailable');
});

test('choice probability of 0.65 is sufficient when the margin is clear', () => {
  const result = select({ decision: { ...confidentFast, probabilities: { fast: 0.65, deep: 0.35 } } });
  assert.equal(result.selectedStrategy, 'fast');
});

test('code-fast classification remains within its fast risk ceiling', () => {
  const codeFastFeatures = { risk_floor: 'fast', classification_status: 'allowlisted_low_risk_code' };
  for (const [decision, expectedSource] of [
    [{ status: 'decision_unavailable', reason: '429' }, 'deterministic_fallback'],
    [{ status: 'invalid_response' }, 'deterministic_fallback'],
    [{ status: 'decision_available', choice: 'fast', probabilities: { fast: 0.64, deep: 0.36 } }, 'deterministic_fallback'],
    [{ status: 'decision_available', choice: 'fast', probabilities: { fast: 0.57, deep: 0.43 } }, 'deterministic_fallback'],
    [{ status: 'decision_available', choice: 'deep', probabilities: { fast: 0.2, deep: 0.8 } }, 'deterministic_fallback'],
  ]) {
    const result = select({ features: codeFastFeatures, decision });
    assert.equal(result.selectedStrategy, 'fast', JSON.stringify(decision));
    assert.equal(result.routeSource, expectedSource, JSON.stringify(decision));
    assert.equal(result.decisionStatus, decision.status === 'decision_unavailable' ? 'unavailable' : decision.status === 'invalid_response' ? 'invalid_response' : 'succeeded');
  }
});

test('C11: code-fast classification can select fast when decision succeeded and is confident', () => {
  const result = select({ features: { risk_floor: 'fast', classification_status: 'allowlisted_low_risk_code' }, decision: confidentFast });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.routeSource, 'model_decision');
  assert.equal(result.decisionStatus, 'succeeded');
});

test('docs-only fast remains unchanged and does not require the code-fast guard', () => {
  const result = select({ features: { risk_floor: 'fast', classification_status: 'allowlisted_docs_only' }, decision: confidentFast });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.routeSource, 'model_decision');
});

test('confidence presence or absence does not alter deterministic selection', () => {
  const withoutConfidence = select({ features: { risk_floor: 'fast', classification_status: 'allowlisted_low_risk_code' }, decision: { ...confidentFast, confidence: null } });
  const withConfidence = select({ features: { risk_floor: 'fast', classification_status: 'allowlisted_low_risk_code' }, decision: confidentFast });
  assert.equal(withoutConfidence.selectedStrategy, withConfidence.selectedStrategy);
  assert.equal(withoutConfidence.routeSource, withConfidence.routeSource);
});

test('RED 3-2: enforce fails closed when no model is certified eligible', () => {
  const emptyEvidence = { verifiedCertificationRefs: [], cliAvailableModels: evidence.cliAvailableModels };
  assert.throws(() => select({
    certifiedCatalog: { catalog: certifiedCatalog, evidence: emptyEvidence },
  }), error => error.message === 'review_model_unavailable');
});

test('RED 3-2: deep risk floor cannot downgrade to fast even with a certified fast model and confident decision', () => {
  const result = select({ features: { risk_floor: 'deep' }, decision: confidentFast });
  assert.equal(result.selectedStrategy, 'deep');
  assert.equal(result.routeSource, 'deterministic_fallback');
});

test('fast risk ceiling caps a deep decision and excludes deep-tier fallback models', () => {
  const result = select({
    features: { risk_floor: 'fast', classification_status: 'allowlisted_low_risk_code' },
    decision: deepResult,
  });
  assert.equal(result.decisionProposal, 'deep');
  assert.equal(result.proposedStrategy, 'fast');
  assert.equal(result.riskFloor, 'fast');
  assert.equal(result.strategyCeiling, 'fast');
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.selectedReviewModel, certifiedCatalog.strategies.fast.preferred_model_id);
  assert.equal(result.fallbackModels.some(modelId => {
    const model = certifiedCatalog.models.find(entry => entry.model_id === modelId);
    return model?.capability_tier === 'deep';
  }), false);
});

test('fast risk ceiling applies to failed, invalid, and weak decisions', () => {
  const decisions = [
    { status: 'decision_unavailable', reason: '429' },
    { status: 'invalid_response' },
    { status: 'decision_available', choice: 'fast', probabilities: { fast: 0.64, deep: 0.36 } },
    deepResult,
  ];
  for (const decision of decisions) {
    const result = select({
      features: { risk_floor: 'fast', classification_status: 'allowlisted_low_risk_code' },
      decision,
    });
    assert.equal(result.selectedStrategy, 'fast', JSON.stringify(decision));
    assert.equal(result.strategyCeiling, 'fast', JSON.stringify(decision));
  }
});

test('fast strategy rejects a certified deep-tier preferred primary', () => {
  const deepPrimaryCatalog = structuredClone(certifiedCatalog);
  deepPrimaryCatalog.strategies.fast.preferred_model_id = deepPrimaryCatalog.strategies.deep.preferred_model_id;
  assert.throws(() => select({
    features: { risk_floor: 'fast' },
    decision: confidentFast,
    certifiedCatalog: {
      catalog: deepPrimaryCatalog,
      evidence: {
        verifiedCertificationRefs: deepPrimaryCatalog.models.map(model => ({
          certification_reference: model.certification_reference,
          model_id: model.model_id,
          capability_tier: model.capability_tier,
          catalog_version: model.catalog_version,
        })),
        cliAvailableModels: deepPrimaryCatalog.models.map(model => model.model_id),
      },
    },
  }), error => error.message === 'review_model_unavailable');
});

test('unknown risk floor fails before selecting a model', () => {
  assert.throws(() => select({
    features: { risk_floor: 'unknown' },
  }), error => error.message === 'review_model_unavailable');
});

test('off mode with an explicit decision LLM opt-in applies the same fast ceiling', () => {
  const optedInBinding = { ...runBinding, mode: 'off', decisionLlmEnabled: true };
  const pinned = {
    catalog: pendingCatalog,
    evidence: {
      cliAvailableModels: pinnedInventory.models,
      index: pinnedIndex,
      revokedRefs: [],
      inventorySha256: pinnedIndex.cli_inventory.sha256,
      cliBinarySha256: pinnedInventory.cli_binary_sha256,
      readEvidence: readConfig,
    },
  };
  const result = select({
    mode: 'off',
    decisionLlmEnabled: true,
    runBinding: optedInBinding,
    features: { risk_floor: 'fast', classification_status: 'allowlisted_low_risk_code' },
    decision: deepResult,
    certifiedCatalog: pinned,
  });
  assert.equal(result.selectedStrategy, 'fast');
  assert.equal(result.selectedReviewModel, pendingCatalog.strategies.fast.preferred_model_id);
  assert.equal(result.fallbackModels.some(modelId => {
    const model = pendingCatalog.models.find(entry => entry.model_id === modelId);
    return model?.capability_tier === 'deep';
  }), false);
});
