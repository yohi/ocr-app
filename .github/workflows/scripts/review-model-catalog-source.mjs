import { createHash } from 'node:crypto';
import { validateCatalogShape } from './validate-review-model-catalog.mjs';

const MAX_CATALOG_BYTES = 48 * 1024;
const JSON_VARIABLE = 'OCR_REVIEW_MODEL_CATALOG_JSON';
const SHA_VARIABLE = 'OCR_REVIEW_MODEL_CATALOG_SHA256';
const SHA_PATTERN = /^sha256:[a-f0-9]{64}$/;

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

export function loadReviewModelCatalogFromEnv(env = process.env) {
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

  try {
    validateCatalogShape(catalog);
  } catch {
    fail('REVIEW_MODEL_CATALOG_SCHEMA_INVALID');
  }
  return { catalog, catalogSha256 };
}
