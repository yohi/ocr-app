import { createHash } from 'node:crypto';

const MAX_CATALOG_BYTES = 48 * 1024;
const JSON_VARIABLE = 'OCR_REVIEW_MODEL_CATALOG_JSON';
const SHA_VARIABLE = 'OCR_REVIEW_MODEL_CATALOG_SHA256';
const SHA_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function serializeCanonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(serializeCanonical).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${serializeCanonical(value[key])}`).join(',')}}`;
  }
  fail('REVIEW_MODEL_CATALOG_INVALID_VALUE');
}

export function canonicalizeReviewModelCatalog(catalog) {
  return serializeCanonical(catalog);
}

export function reviewModelCatalogSha256(catalog) {
  const canonicalJson = canonicalizeReviewModelCatalog(catalog);
  return `sha256:${createHash('sha256').update(canonicalJson, 'utf8').digest('hex')}`;
}

export function loadReviewModelCatalogDataFromEnv(env = process.env) {
  const rawJson = env?.[JSON_VARIABLE];
  const expectedSha256 = env?.[SHA_VARIABLE];
  if (typeof rawJson !== 'string' || typeof expectedSha256 !== 'string') {
    fail('REVIEW_MODEL_CATALOG_CONFIG_MISSING');
  }
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_CATALOG_BYTES) {
    fail('REVIEW_MODEL_CATALOG_TOO_LARGE');
  }
  if (!SHA_PATTERN.test(expectedSha256)) {
    fail('REVIEW_MODEL_CATALOG_HASH_INVALID');
  }

  let catalog;
  try {
    catalog = JSON.parse(rawJson);
  } catch {
    fail('REVIEW_MODEL_CATALOG_INVALID_JSON');
  }

  let catalogSha256;
  try {
    catalogSha256 = reviewModelCatalogSha256(catalog);
  } catch {
    fail('REVIEW_MODEL_CATALOG_INVALID_VALUE');
  }
  if (catalogSha256 !== expectedSha256) {
    fail('REVIEW_MODEL_CATALOG_HASH_MISMATCH');
  }
  return { catalog, catalogSha256 };
}

export function loadReviewModelCatalogForDiagnosticsFromEnv(env = process.env) {
  const { catalog, catalogSha256 } = loadReviewModelCatalogDataFromEnv(env);
  const models = Array.isArray(catalog?.models)
    ? catalog.models
      .filter(entry => typeof entry?.model_id === 'string' && MODEL_ID.test(entry.model_id))
      .map(entry => ({
        model_id: entry.model_id,
        catalog_version: entry.catalog_version,
        certification_status: entry.certification_status,
        certification_reference: entry.certification_reference,
      }))
    : [];
  return {
    catalog: {
      schema_version: catalog?.schema_version,
      catalog_version: catalog?.catalog_version,
      models,
    },
    catalogSha256,
  };
}

// Activation-time check. A preferred model outside its strategy tier passes the
// schema but is rejected later by the strategy ceiling, so report it up front.
// This is not an authorization decision and never widens what may run.
export function findCatalogAlignmentIssues(catalog, { quotaPools } = {}) {
  const errors = [];
  const warnings = [];
  const byId = new Map((Array.isArray(catalog?.models) ? catalog.models : []).map(model => [model?.model_id, model]));
  for (const strategy of ['fast', 'deep']) {
    const preferred = byId.get(catalog?.strategies?.[strategy]?.preferred_model_id);
    if (!preferred) errors.push({ code: 'PREFERRED_MODEL_MISSING', strategy });
    else if (preferred.certification_status !== 'certified') errors.push({ code: 'PREFERRED_MODEL_NOT_CERTIFIED', strategy });
    else if (preferred.capability_tier !== strategy) errors.push({ code: 'STRATEGY_TIER_MISMATCH', strategy });
  }
  const deep = byId.get(catalog?.strategies?.deep?.preferred_model_id);
  if (deep && Array.isArray(quotaPools?.pools)) {
    // Unmapped models form their own pool, matching the Host's quota handling.
    const poolOf = id => quotaPools.pools.find(pool => pool.models.includes(id))?.pool_id ?? id;
    const independent = (Array.isArray(deep.allowed_fallbacks) ? deep.allowed_fallbacks : []).some(id => {
      const model = byId.get(id);
      return model?.certification_status === 'certified' && model.capability_tier === 'deep'
        && poolOf(id) !== poolOf(deep.model_id);
    });
    if (!independent) warnings.push({ code: 'INDEPENDENT_FALLBACK_MISSING', strategy: 'deep' });
  }
  return { errors, warnings };
}
