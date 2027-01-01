import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { isPinnedTerminalModelApproved, validatePinnedModelCertification } from './pinned-model-certification.mjs';
import { isReviewRuntimeAvailable } from './review-api-routes.mjs';

export { isPinnedTerminalModelApproved };

const schema = JSON.parse(readFileSync(new URL('../config/review-model-catalog.schema.json', import.meta.url), 'utf8'));
const validateSchema = new Ajv2020({ allErrors: true }).compile(schema);
const tierRank = Object.freeze({ fast: 0, deep: 1 });

function fail(code) {
  throw new Error(code);
}

export function validateCatalogShape(catalog) {
  if (!validateSchema(catalog)) fail('invalid_catalog_shape');
}

function rejectDuplicateIdentifiers(models) {
  const identifiers = new Set();
  for (const model of models) {
    if (typeof model?.model_id !== 'string') continue;
    if (identifiers.has(model.model_id)) fail('duplicate_model_id');
    identifiers.add(model.model_id);
  }
}

function rejectDuplicateFallbacks(models) {
  for (const model of models) {
    if (Array.isArray(model?.allowed_fallbacks) && new Set(model.allowed_fallbacks).size !== model.allowed_fallbacks.length) {
      fail('duplicate_fallback');
    }
  }
}

function validatePreferredModels(catalog, models) {
  for (const strategy of ['fast', 'deep']) {
    const preferred = models.get(catalog.strategies[strategy].preferred_model_id);
    if (!preferred) fail('preferred_model_missing');
    if (tierRank[preferred.capability_tier] < tierRank[strategy]) fail('tier_degradation');
  }
}

function validateModelFallbacks(model, models) {
  const seenFallbacks = new Set();
  for (const fallbackId of model.allowed_fallbacks) {
    if (!models.has(fallbackId)) fail('fallback_model_missing');
    if (fallbackId === model.model_id) fail('fallback_self_reference');
    if (seenFallbacks.has(fallbackId)) fail('duplicate_fallback');
    seenFallbacks.add(fallbackId);
  }
}

function validateFallbackGraph(models) {
  const visiting = new Set();
  const visited = new Set();
  function visit(modelId) {
    if (visiting.has(modelId)) fail('fallback_cycle');
    if (visited.has(modelId)) return;
    visiting.add(modelId);
    for (const fallbackId of models.get(modelId).allowed_fallbacks) visit(fallbackId);
    visiting.delete(modelId);
    visited.add(modelId);
  }
  for (const modelId of models.keys()) visit(modelId);
}

function validateFallbackTiers(catalog, models) {
  for (const model of catalog.models) {
    for (const fallbackId of model.allowed_fallbacks) {
      if (tierRank[models.get(fallbackId).capability_tier] < tierRank[model.capability_tier]) fail('tier_degradation');
    }
  }
}

function certificationIsVerified(model, verifiedCertificationRefs) {
  return Array.isArray(verifiedCertificationRefs) && verifiedCertificationRefs.some(reference =>
    reference?.certification_reference === model.certification_reference &&
    reference?.model_id === model.model_id &&
    reference?.capability_tier === model.capability_tier &&
    reference?.catalog_version === model.catalog_version,
  );
}

export function validateCatalogSemantics(catalog, { verifiedCertificationRefs, cliAvailableModels } = {}) {
  if (Array.isArray(catalog?.models)) {
    rejectDuplicateIdentifiers(catalog.models);
    rejectDuplicateFallbacks(catalog.models);
  }
  validateCatalogShape(catalog);
  const models = new Map();
  for (const model of catalog.models) {
    if (models.has(model.model_id)) fail('duplicate_model_id');
    if (model.catalog_version !== catalog.catalog_version) fail('catalog_version_mismatch');
    if (!Array.isArray(cliAvailableModels) || !isReviewRuntimeAvailable(model.model_id, cliAvailableModels)) {
      fail('model_unavailable');
    }
    models.set(model.model_id, model);
  }

  validatePreferredModels(catalog, models);

  for (const model of catalog.models) {
    validateModelFallbacks(model, models);
    if (model.certification_status === 'certified' && !certificationIsVerified(model, verifiedCertificationRefs)) {
      fail('certification_reference_unverified');
    }
  }

  validateFallbackGraph(models);
  validateFallbackTiers(catalog, models);
}

// The opt-in "off" route is advisory: use only models explicitly allowlisted
// in the pinned catalog AND listed for the exact pinned CLI binary. It does not
// assert that time-limited Owner/capability certifications remain valid.
export function resolvePinnedModels(catalog, strategy, evidence) {
  if (strategy !== 'fast' && strategy !== 'deep') fail('review_model_unavailable');
  try {
    rejectDuplicateIdentifiers(catalog?.models ?? []);
    rejectDuplicateFallbacks(catalog?.models ?? []);
    validateCatalogShape(catalog);
    const byId = new Map(catalog.models.map(model => [model.model_id, model]));
    if (catalog.models.some(model => model.catalog_version !== catalog.catalog_version)) throw new Error('version');
    validatePreferredModels(catalog, byId);
    for (const model of catalog.models) validateModelFallbacks(model, byId);
    validateFallbackGraph(byId);
    validateFallbackTiers(catalog, byId);
    const available = evidence?.cliAvailableModels;
    if (!Array.isArray(available) || new Set(available).size !== available.length) throw new Error('inventory');
    const primary = byId.get(catalog.strategies[strategy].preferred_model_id);
    const fallbacks = primary.allowed_fallbacks.map(id => byId.get(id));
    const eligible = model => model?.certification_status === 'certified'
      && isReviewRuntimeAvailable(model.model_id, available)
      && tierRank[model.capability_tier] >= tierRank[strategy];
    if (![primary, ...fallbacks].every(eligible)) throw new Error('not_allowlisted');
    // Expiration is ignored in advisory mode; explicit revocation and the
    // exact model-specific certificate contents remain required.
    if ([primary, ...fallbacks].some(model => !validatePinnedModelCertification({ model, evidence }))) {
      throw new Error('revoked_or_unbound');
    }
    return {
      primaryModelId: primary.model_id,
      allowedFallbackModels: fallbacks.map(model => model.model_id),
      capabilityTier: primary.capability_tier,
    };
  } catch {
    fail('review_model_unavailable');
  }
}

export function resolveCertifiedModels(catalog, strategy, evidence) {
  if (strategy !== 'fast' && strategy !== 'deep') fail('review_model_unavailable');
  try {
    validateCatalogSemantics(catalog, evidence);
  } catch {
    fail('review_model_unavailable');
  }

  const minimumRank = tierRank[strategy];
  const models = new Map(catalog.models.map(model => [model.model_id, model]));
  const primary = models.get(catalog.strategies[strategy].preferred_model_id);
  const eligible = model => model?.certification_status === 'certified' &&
    certificationIsVerified(model, evidence?.verifiedCertificationRefs) &&
    evidence?.cliAvailableModels?.includes(model.model_id) &&
    tierRank[model.capability_tier] >= minimumRank;
  if (!eligible(primary)) fail('review_model_unavailable');

  const fallbacks = primary.allowed_fallbacks.map(modelId => models.get(modelId));
  if (fallbacks.some(model => !eligible(model))) fail('review_model_unavailable');
  return {
    primaryModelId: primary.model_id,
    allowedFallbackModels: fallbacks.map(model => model.model_id),
    capabilityTier: primary.capability_tier,
  };
}

export function capResolvedModels(catalog, resolved, strategy, strategyCeiling) {
  if (strategyCeiling === undefined) return resolved;
  if (!['fast', 'deep'].includes(strategy) || !Object.hasOwn(tierRank, strategyCeiling) ||
      tierRank[strategy] > tierRank[strategyCeiling]) fail('review_model_unavailable');
  const models = new Map(catalog?.models?.map(model => [model.model_id, model]) ?? []);
  const primary = models.get(resolved?.primaryModelId);
  if (!Object.hasOwn(tierRank, primary?.capability_tier) ||
      tierRank[primary.capability_tier] < tierRank[strategy] ||
      tierRank[primary.capability_tier] > tierRank[strategyCeiling] ||
      !Array.isArray(resolved?.allowedFallbackModels)) fail('review_model_unavailable');
  return {
    ...resolved,
    allowedFallbackModels: resolved.allowedFallbackModels.filter(modelId => {
      const model = models.get(modelId);
      return Object.hasOwn(tierRank, model?.capability_tier) &&
        tierRank[model.capability_tier] >= tierRank[strategy] &&
        tierRank[model.capability_tier] <= tierRank[strategyCeiling];
    }),
  };
}
