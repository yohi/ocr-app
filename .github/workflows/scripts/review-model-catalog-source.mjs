import {
  canonicalizeReviewModelCatalog,
  loadReviewModelCatalogDataFromEnv,
  reviewModelCatalogSha256,
} from './review-model-catalog-metadata.mjs';
import { validateCatalogShape } from './validate-review-model-catalog.mjs';

export { canonicalizeReviewModelCatalog, reviewModelCatalogSha256 };

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

export function loadReviewModelCatalogFromEnv(env = process.env) {
  const { catalog, catalogSha256 } = loadReviewModelCatalogDataFromEnv(env);

  try {
    validateCatalogShape(catalog);
  } catch {
    fail('REVIEW_MODEL_CATALOG_SCHEMA_INVALID');
  }
  return { catalog, catalogSha256 };
}
