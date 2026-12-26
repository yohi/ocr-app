import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import * as source from './review-model-catalog-source.mjs';

const catalog = {
  unknown_risk_strategy: 'deep',
  strategies: {
    fast: { preferred_model_id: 'sample-model' },
    deep: { preferred_model_id: 'sample-model' },
  },
  schema_version: '1',
  models: [{
    catalog_version: '0.0.1',
    model_id: 'sample-model',
    certification_reference: null,
    certification_status: 'pending',
    capability_tier: 'deep',
    allowed_fallbacks: [],
  }],
  catalog_version: '0.0.1',
};

const canonicalCatalog = '{"catalog_version":"0.0.1","models":[{"allowed_fallbacks":[],"capability_tier":"deep","catalog_version":"0.0.1","certification_reference":null,"certification_status":"pending","model_id":"sample-model"}],"schema_version":"1","strategies":{"deep":{"preferred_model_id":"sample-model"},"fast":{"preferred_model_id":"sample-model"}},"unknown_risk_strategy":"deep"}';
const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const invoke = (name, ...args) => {
  assert.equal(typeof source[name], 'function', `expected ${name} to be exported`);
  return source[name](...args);
};
const validEnv = () => ({
  OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(catalog),
  OCR_REVIEW_MODEL_CATALOG_SHA256: digest(canonicalCatalog),
});

test('canonical catalog JSON sorts object keys recursively and preserves array order', () => {
  assert.equal(invoke('canonicalizeReviewModelCatalog', catalog), canonicalCatalog);
  assert.equal(invoke('canonicalizeReviewModelCatalog', { list: [{ z: 1, a: 2 }, { a: 3, z: 4 }] }),
    '{"list":[{"a":2,"z":1},{"a":3,"z":4}]}');
});

test('catalog digest is computed from canonical UTF-8 JSON', () => {
  assert.equal(invoke('reviewModelCatalogSha256', catalog), digest(canonicalCatalog));
});

test('loader accepts matching Variables and returns the validated catalog snapshot', () => {
  const loaded = invoke('loadReviewModelCatalogFromEnv', validEnv());
  assert.deepEqual(loaded.catalog, catalog);
  assert.equal(loaded.catalogSha256, digest(canonicalCatalog));
});

test('off-mode catalog metadata loading does not import Ajv', () => {
  const moduleUrl = new URL('./review-model-catalog-metadata.mjs', import.meta.url).href;
  const script = `
    import Module from 'node:module';
    const originalLoad = Module._load;
    Module._load = function(request, ...args) {
      if (request.includes('ajv/dist/2020.js')) throw new Error('AJV_LOADED_IN_LEGACY_MODE');
      return originalLoad.call(this, request, ...args);
    };
    const source = await import(${JSON.stringify(moduleUrl)});
    const loaded = source.loadReviewModelCatalogForDiagnosticsFromEnv(process.env);
    if (loaded.catalog.models[0].model_id !== 'sample-model') throw new Error('DIAGNOSTIC_CATALOG_MISSING');
    if ('allowed_fallbacks' in loaded.catalog.models[0]) throw new Error('DIAGNOSTIC_CATALOG_NOT_MINIMAL');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, ...validEnv() },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('loader rejects absent or partial catalog Variables with a fixed error', () => {
  for (const env of [{}, { OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(catalog) },
    { OCR_REVIEW_MODEL_CATALOG_SHA256: digest(canonicalCatalog) }]) {
    assert.throws(() => invoke('loadReviewModelCatalogFromEnv', env), error => {
      assert.equal(error.code, 'REVIEW_MODEL_CATALOG_CONFIG_MISSING');
      assert.doesNotMatch(error.message, /sample-model/);
      return true;
    });
  }
});

test('loader rejects oversized JSON before parsing it', () => {
  const secretMarker = 'DO_NOT_LOG_THIS_CATALOG';
  assert.throws(() => invoke('loadReviewModelCatalogFromEnv', {
    OCR_REVIEW_MODEL_CATALOG_JSON: secretMarker + ' '.repeat(48 * 1024),
    OCR_REVIEW_MODEL_CATALOG_SHA256: digest('irrelevant'),
  }), error => {
    assert.equal(error.code, 'REVIEW_MODEL_CATALOG_TOO_LARGE');
    assert.doesNotMatch(error.message, new RegExp(secretMarker));
    return true;
  });
});

test('loader enforces the limit in UTF-8 bytes, not JavaScript characters', () => {
  const rawJson = `{"value":"${'é'.repeat(24 * 1024)}"}`;
  assert.ok(rawJson.length < 48 * 1024);
  assert.ok(Buffer.byteLength(rawJson, 'utf8') > 48 * 1024);
  assert.throws(() => invoke('loadReviewModelCatalogFromEnv', {
    OCR_REVIEW_MODEL_CATALOG_JSON: rawJson,
    OCR_REVIEW_MODEL_CATALOG_SHA256: digest('irrelevant'),
  }), { code: 'REVIEW_MODEL_CATALOG_TOO_LARGE' });
});

test('loader rejects malformed JSON without exposing its input', () => {
  const secretMarker = 'DO_NOT_LOG_THIS_CATALOG';
  assert.throws(() => invoke('loadReviewModelCatalogFromEnv', {
    OCR_REVIEW_MODEL_CATALOG_JSON: `{"model":"${secretMarker}"`,
    OCR_REVIEW_MODEL_CATALOG_SHA256: digest('irrelevant'),
  }), error => {
    assert.equal(error.code, 'REVIEW_MODEL_CATALOG_INVALID_JSON');
    assert.doesNotMatch(error.message, new RegExp(secretMarker));
    return true;
  });
});

test('loader rejects malformed and mismatched expected digests', () => {
  const env = validEnv();
  assert.throws(() => invoke('loadReviewModelCatalogFromEnv', {
    ...env, OCR_REVIEW_MODEL_CATALOG_SHA256: 'not-a-digest',
  }), { code: 'REVIEW_MODEL_CATALOG_HASH_INVALID' });
  assert.throws(() => invoke('loadReviewModelCatalogFromEnv', {
    ...env, OCR_REVIEW_MODEL_CATALOG_SHA256: digest('different catalog'),
  }), { code: 'REVIEW_MODEL_CATALOG_HASH_MISMATCH' });
});

test('loader rejects JSON that does not match the catalog schema', () => {
  const invalid = { not_a_catalog: true };
  assert.throws(() => invoke('loadReviewModelCatalogFromEnv', {
    OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(invalid),
    OCR_REVIEW_MODEL_CATALOG_SHA256: digest('{"not_a_catalog":true}'),
  }), { code: 'REVIEW_MODEL_CATALOG_SCHEMA_INVALID' });
});

test('hash CLI prints only the canonical digest without importing Ajv', () => {
  const directory = mkdtempSync(join(tmpdir(), 'review-model-catalog-hash-'));
  try {
    const file = join(directory, 'catalog.json');
    const preload = join(directory, 'deny-ajv.cjs');
    const model = (model_id, capability_tier) => ({ ...catalog.models[0], model_id, capability_tier,
      certification_status: 'certified', certification_reference: `sha256:${'a'.repeat(64)}` });
    const activatable = { ...catalog, models: [model('fast-model', 'fast'), model('sample-model', 'deep'), model('deep-model', 'deep')],
      strategies: { fast: { preferred_model_id: 'fast-model' }, deep: { preferred_model_id: 'deep-model' } } };
    activatable.models[2].allowed_fallbacks = ['sample-model'];
    writeFileSync(file, JSON.stringify(activatable));
    writeFileSync(preload, [
      "const Module = require('node:module');",
      'const originalLoad = Module._load;',
      "Module._load = function(request, ...args) {",
      "  if (request.includes('ajv/dist/2020.js')) throw new Error('AJV_IMPORTED_BY_HASH_CLI');",
      '  return originalLoad.call(this, request, ...args);',
      '};',
    ].join('\n'));
    const result = spawnSync(process.execPath, [
      new URL('./hash-review-model-catalog.mjs', import.meta.url).pathname,
      file,
    ], {
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: `--require=${preload}` },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, invoke('reviewModelCatalogSha256', activatable) + '\n');
    assert.equal(result.stderr, '');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
