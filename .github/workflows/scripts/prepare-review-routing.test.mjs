import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { createHash } from 'node:crypto';
import { hashRoutingSourceManifest } from './routing-authorization.mjs';
import { canonicalizeReviewModelCatalog, reviewModelCatalogSha256 } from './review-model-catalog-source.mjs';
import {
  createRunBindingFromEnv, loadRouteFromFile, readSelectedReviewRoute,
  serializeSelectedReviewRoute, writeSelectedReviewRoute, prepareRoutingStep,
} from './prepare-review-routing.mjs';

const env = mode => ({ GITHUB_RUN_ID: '9007199254740993', GITHUB_RUN_ATTEMPT: '2', COMMIT_SHA: 'a'.repeat(40), DECISION_ROUTING_MODE: mode,
  GITHUB_REPOSITORY: 'central-org/central-repo',
  OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(catalogFixture),
  OCR_REVIEW_MODEL_CATALOG_SHA256: reviewModelCatalogSha256(catalogFixture) });
const binding = () => createRunBindingFromEnv(env('shadow'));
const preparation = () => ({
  route: { status: 'degraded', reviewableCount: 2, selectedStrategy: null, proposedStrategy: 'fast', decisionProposal: null, riskFloor: 'fast', strategyCeiling: 'fast', selectedReviewModel: null, fallbackModels: [], routeSource: 'deterministic_fallback', decisionStatus: 'unavailable' },
  runBinding: binding(),
  policyVersions: { policyVersion: '1.0.0', modelCatalogVersion: '1.2.0' },
});
const route = () => serializeSelectedReviewRoute(preparation());
const hash = value => createHash('sha256').update(value).digest('hex');
const runGitFixture = (sha, oldSha, repo = 'owner/repo') => async (_command, args) => {
  if (args[0] === 'config') return Buffer.from(`https://github.com/${repo}.git\n`);
  if (args[0] === 'rev-parse') return Buffer.from(`${sha}\n`);
  if (args[0] === 'merge-base') return Buffer.from(`${oldSha}\n`);
  if (args.includes('--name-status')) return Buffer.from('M\0src/example.js\0');
  if (args.includes('--numstat')) return Buffer.from('1\t0\tsrc/example.js\0');
  if (args.includes('--raw')) return Buffer.from(`:100644 100644 ${oldSha} ${sha} M\0src/example.js\0`);
  return Buffer.alloc(0);
};
const riskPolicyFixture = JSON.parse(readFileSync(new URL('../config/review-risk-policy.json', import.meta.url), 'utf8'));
const catalogFixture = JSON.parse(readFileSync(new URL('../config/review-model-catalog.json', import.meta.url), 'utf8'));
const egressPolicyFixture = JSON.parse(readFileSync(new URL('../config/decision-egress-policy.json', import.meta.url), 'utf8'));
const allowedEgressPolicyFixture = { schema_version: '1', destination: 'openrouter-decisions', policy_version: '1',
  approval_reference_format: 'OWNER-<approval-id>', allowed_repositories: [{ id: 1, full_name: 'owner/repo', approval_ref: 'OWNER-TEST' }] };
const egressPolicyFs = overrides => ({ ...fs, ...overrides,
  readFileSync(path, ...args) {
    if (String(path).endsWith('decision-egress-policy.json')) return JSON.stringify({ schema_version: '1', destination: 'openrouter-decisions',
      policy_version: '1', approval_reference_format: 'OWNER-<approval-id>',
      allowed_repositories: [{ id: 1, full_name: 'owner/repo', approval_ref: 'OWNER-TEST' }] });
    return fs.readFileSync(path, ...args);
  },
});
function trustedInputs(mode, digests = {}) {
  const policySha256 = digests.policySha256 ?? `sha256:${'b'.repeat(64)}`;
  const catalogSha256 = digests.catalogSha256 ?? reviewModelCatalogSha256(catalogFixture);
  const sourceManifestSha256 = digests.sourceManifestSha256 ?? `sha256:${'d'.repeat(64)}`;
  const kinds = ['owner_operation', 'security', 'audit_operation', ...(mode === 'enforce' ? ['g1', 'g2', 'g3', 'g4'] : ['g1'])];
  const operationalDossiers = {};
  const approvals = kinds.map((kind, i) => {
    const ref = `OWNER-TASK-${i}`;
    const dossier = { schema_version: '1', ref, kind, issuer: 'owner', owner_decision: 'approve', repo_id: 1,
      full_name: 'owner/repo', allowed_modes: ['shadow', 'enforce'], allowed_effects: ['routing'],
      source_manifest_sha256: sourceManifestSha256, policy_sha256: policySha256, catalog_sha256: catalogSha256,
      issued_at: '2025-01-01T00:00:00.000Z', expires_at: '2027-01-01T00:00:00.000Z', revocation_ref: ref };
    const subject_sha256 = kind === 'owner_operation' || kind === 'security' || kind === 'audit_operation'
      ? `sha256:${hash(JSON.stringify(dossier))}` : sourceManifestSha256;
    if (kind === 'owner_operation' || kind === 'security' || kind === 'audit_operation') operationalDossiers[ref] = Buffer.from(JSON.stringify(dossier));
    return { ref, kind, repo_id: 1, full_name: 'owner/repo', subject_sha256,
      issued_at: '2025-01-01T00:00:00.000Z', expires_at: '2027-01-01T00:00:00.000Z' };
  });
  return { policySha256, catalogSha256, sourceManifestSha256, operationalDossiers,
    riskPolicy: riskPolicyFixture, egressPolicy: egressPolicyFixture, catalog: catalogFixture, index: {},
    readCliIdentity: async () => ({ binarySha256: 'e'.repeat(64) }),
    readEvidence: () => { throw new Error('unexpected evidence read'); },
    registry: { schema_version: '1', approvals, revoked_refs: [], activations: [{ repo_id: 1,
      full_name: 'owner/repo', mode, issued_at: '2025-01-01T00:00:00.000Z', expires_at: '2027-01-01T00:00:00.000Z',
      policy_sha256: policySha256, catalog_sha256: catalogSha256, approval_refs: approvals.map(item => item.ref) }] } };
}

function certificationFixture(digests) {
  const trust = trustedInputs('enforce', digests);
  trust.egressPolicy = allowedEgressPolicyFixture;
  const binary = Buffer.from('test-cli-binary');
  const evidence = new Map();
  const now = '2026-01-01T00:00:00.000Z';
  const expires = '2027-01-01T00:00:00.000Z';
  const models = [
    { model_id: 'certified-primary', capability_tier: 'deep', certification_status: 'certified', certification_reference: null, allowed_fallbacks: ['certified-fallback'], catalog_version: '2.0.0' },
    { model_id: 'certified-fallback', capability_tier: 'deep', certification_status: 'certified', certification_reference: null, allowed_fallbacks: [], catalog_version: '2.0.0' },
  ];
  const catalog = { schema_version: '1', catalog_version: '2.0.0', models,
    strategies: { fast: { preferred_model_id: 'certified-fallback' }, deep: { preferred_model_id: 'certified-primary' } }, unknown_risk_strategy: 'deep' };
  const inventory = { schema_version: '1', cli_version: '1.0.0', cli_binary_sha256: hash(binary),
    models: models.map(model => model.model_id), observed_at: now, expires_at: expires };
  const inventoryBytes = Buffer.from(JSON.stringify(inventory));
  const certifications = models.map((model, index) => {
    const capabilityBytes = Buffer.from(`capability-${index}`);
    const certification = { schema_version: '1', model_id: model.model_id, capability_tier: model.capability_tier,
      catalog_version: catalog.catalog_version, issued_at: now, expires_at: expires,
      capability_evidence_sha256: hash(capabilityBytes), cli_evidence_sha256: hash(inventoryBytes) };
    const bytes = Buffer.from(JSON.stringify(certification));
    const ref = `OWNER-CERT-${index}`;
    const capabilityRef = `OWNER-CAP-${index}`;
    const approval = (approvalRef, kind, digest) => ({ ref: approvalRef, kind, repo_id: 1, full_name: 'owner/repo',
      subject_sha256: `sha256:${digest}`, issued_at: now, expires_at: expires });
    trust.registry.approvals.push(approval(ref, 'model', hash(bytes)), approval(capabilityRef, 'model', hash(capabilityBytes)));
    evidence.set(`cert-${index}.json`, bytes);
    evidence.set(`capability-${index}.bin`, capabilityBytes);
    model.certification_reference = `sha256:${hash(bytes)}`;
    return { path: `cert-${index}.json`, sha256: hash(bytes), approval_ref: ref };
  });
  evidence.set('inventory.json', inventoryBytes);
  trust.registry.approvals.push({ ref: 'OWNER-CLI', kind: 'cli_inventory', repo_id: 1, full_name: 'owner/repo',
    subject_sha256: `sha256:${hash(inventoryBytes)}`, issued_at: now, expires_at: expires });
  trust.index = { schema_version: '1', certifications,
    cli_inventory: { path: 'inventory.json', sha256: hash(inventoryBytes), approval_ref: 'OWNER-CLI' } };
  trust.catalog = catalog;
  trust.catalogSha256 = reviewModelCatalogSha256(catalog);
  trust.readEvidence = path => {
    const bytes = evidence.get(path);
    if (!bytes) throw new Error('missing evidence');
    return bytes;
  };
  trust.fetchCurrentAuthorization = async () => ({ registry: trust.registry, operationalDossiers: trust.operationalDossiers });
  return { trust, binary, now, evidence };
}

const CENTRAL_MANIFEST_PATHS = [
  '.github/workflows/ocr-engine.yml', '.github/workflows/package.json', '.github/workflows/package-lock.json',
  '.github/workflows/config/review-risk-policy.json', '.github/workflows/config/decision-egress-policy.json',
  '.github/workflows/config/review-model-catalog.json', '.github/workflows/config/review-model-catalog.schema.json',
  '.github/workflows/config/review-model-quota-pools.json',
];
function createCentralCheckout(root, registry, overrides = {}) {
  const configDir = join(root, '.github/workflows/config');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(configDir, 'routing-evidence'), { recursive: true });
  const centralFiles = {
    '.github/workflows/ocr-engine.yml': 'name: central\n',
    '.github/workflows/package.json': '{}\n',
    '.github/workflows/package-lock.json': '{}\n',
    '.github/workflows/config/review-risk-policy.json': JSON.stringify(overrides.riskPolicy ?? riskPolicyFixture),
    '.github/workflows/config/decision-egress-policy.json': JSON.stringify(overrides.egressPolicy ?? egressPolicyFixture),
    '.github/workflows/config/review-model-catalog.json': JSON.stringify(overrides.catalog ?? catalogFixture),
    '.github/workflows/config/review-model-catalog.schema.json': '{}\n',
    '.github/workflows/config/review-model-quota-pools.json': JSON.stringify({ schema_version: '1', pools: [] }),
    '.github/workflows/config/routing-authorization.json': JSON.stringify(registry),
    '.github/workflows/config/review-certification-index.json': JSON.stringify(overrides.index ?? { schema_version: '1', certifications: [], cli_inventory: {} }),
  };
  for (const [path, contents] of Object.entries(centralFiles)) {
    const absolute = join(root, path);
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, contents);
  }
}

test('run binding keeps canonical run ID and freezes runner identity', () => {
  const binding = createRunBindingFromEnv(env('shadow'));
  assert.equal(binding.workflowRunId, '9007199254740993');
  assert.equal(binding.runAttempt, 2);
  assert.equal(Object.isFrozen(binding), true);
});

test('route serializer emits the exact 20-key version-2 contract and writer seals the standalone route privately', () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-'));
  try {
    const serialized = route();
    assert.deepEqual(Object.keys(serialized), ['schema_version', 'workflow_run_id', 'run_attempt', 'head_sha', 'effective_mode', 'decision_llm_enabled', 'status', 'reviewable_file_count', 'proposed_strategy', 'decision_proposal', 'risk_floor', 'strategy_ceiling', 'selected_strategy', 'selected_model_id', 'fallback_models', 'terminal_model_id', 'route_source', 'decision_status', 'policy_version', 'model_catalog_version']);
    const path = join(runTemp, 'ocr-selected-route.json');
    writeSelectedReviewRoute({ runTemp, result: preparation() });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readSelectedReviewRoute({ runBinding: binding(), runTemp }), serialized);
    assert.throws(() => writeSelectedReviewRoute({ runTemp, result: preparation() }));
    const invalid = { ...route(), extra: 'no' };
    assert.throws(() => loadRouteFromFile(path, { readFileSync: () => JSON.stringify(invalid) }));
    assert.throws(() => loadRouteFromFile(path, {
      readFileSync: () => JSON.stringify({ ...serialized, workflow_run_id: '09007199254740993' }),
    }), { message: 'ROUTE_SCHEMA_INVALID' });
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('off+Decision route seals the configured terminal model and rejects missing or cross-mode values', () => {
  const runBinding = createRunBindingFromEnv({
    ...env('off'), DECISION_LLM_ENABLED: 'true',
  });
  const base = {
    route: { status: 'prepared', reviewableCount: 1, selectedStrategy: 'deep',
      proposedStrategy: 'deep', decisionProposal: null, riskFloor: 'deep', strategyCeiling: 'deep', selectedReviewModel: 'model/deep', fallbackModels: ['model/fallback'],
      terminalModelId: 'model/configured-terminal', routeSource: 'deterministic_fallback',
      decisionStatus: 'unavailable' },
    runBinding,
    policyVersions: { policyVersion: '1.0.0', modelCatalogVersion: '1.2.0' },
  };
  const selected = serializeSelectedReviewRoute(base);
  assert.equal(selected.terminal_model_id, 'model/configured-terminal');
  assert.equal(selected.selected_model_id, 'model/deep');
  assert.throws(() => serializeSelectedReviewRoute({
    ...base, route: { ...base.route, terminalModelId: undefined },
  }), { message: 'ROUTE_SCHEMA_INVALID' });
  assert.throws(() => serializeSelectedReviewRoute({
    ...base, route: { ...base.route, terminalModelId: 'INVALID MODEL' },
  }), { message: 'ROUTE_SCHEMA_INVALID' });
  assert.throws(() => loadRouteFromFile('/unused', {
    readFileSync: () => JSON.stringify({ ...selected, terminal_model_id: null }),
  }), { message: 'ROUTE_SCHEMA_INVALID' });
  assert.throws(() => loadRouteFromFile('/unused', {
    readFileSync: () => JSON.stringify({ ...selected, terminal_model_id: 'model/tampered', extra: true }),
  }), { message: 'ROUTE_SCHEMA_INVALID' });
  const enforce = serializeSelectedReviewRoute({
    ...base, runBinding: createRunBindingFromEnv(env('enforce')),
  });
  assert.equal(enforce.terminal_model_id, null);
  assert.throws(() => loadRouteFromFile('/unused', {
    readFileSync: () => JSON.stringify({ ...enforce, terminal_model_id: 'model/configured-terminal' }),
  }), { message: 'ROUTE_SCHEMA_INVALID' });
});

test('deep risk floor rejects a fast selected strategy', () => {
  const routeInput = {
    route: { status: 'prepared', reviewableCount: 1, selectedStrategy: 'fast', proposedStrategy: 'deep',
      decisionProposal: null, riskFloor: 'deep', strategyCeiling: 'deep', selectedReviewModel: 'model/deep',
      fallbackModels: [], routeSource: 'deterministic_fallback', decisionStatus: 'unavailable' },
    runBinding: createRunBindingFromEnv(env('enforce')),
    policyVersions: { policyVersion: '1.0.0', modelCatalogVersion: '1.2.0' },
  };

  assert.throws(() => serializeSelectedReviewRoute(routeInput), { message: 'ROUTE_SCHEMA_INVALID' });
});

test('enforce route carries only selected certified execution fields', () => {
  const routeInput = {
    route: { status: 'prepared', reviewableCount: 1, selectedStrategy: 'deep', proposedStrategy: 'deep', decisionProposal: null, riskFloor: 'deep', strategyCeiling: 'deep', selectedReviewModel: 'model/deep', fallbackModels: ['model/deep-fallback'], routeSource: 'deterministic_fallback', decisionStatus: 'unavailable' },
    runBinding: createRunBindingFromEnv(env('enforce')),
    policyVersions: { policyVersion: '1.0.0', modelCatalogVersion: '1.2.0' },
  };
  const serialized = serializeSelectedReviewRoute(routeInput);
  assert.equal(serialized.selected_model_id, 'model/deep');
  assert.deepEqual(serialized.fallback_models, ['model/deep-fallback']);
  assert.equal(Object.hasOwn(serialized, 'decision_latency_ms'), false);
  assert.equal(Object.hasOwn(serialized, 'selected_review_model'), false);
});

test('enforce route rejects a missing model when reviewable files exist', () => {
  const routeInput = {
    route: { status: 'degraded', reviewableCount: 1, selectedStrategy: 'deep', proposedStrategy: 'deep', decisionProposal: null, riskFloor: 'deep', strategyCeiling: 'deep', selectedReviewModel: null, fallbackModels: [], routeSource: 'deterministic_fallback', decisionStatus: 'unavailable' },
    runBinding: createRunBindingFromEnv(env('enforce')),
    policyVersions: { policyVersion: '1.0.0', modelCatalogVersion: '1.2.0' },
  };

  assert.throws(() => serializeSelectedReviewRoute(routeInput), { message: 'ROUTE_SCHEMA_INVALID' });
});

test('saved route binding mismatch fails before a caller can spawn Host', () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-mismatch-'));
  let spawnCount = 0;
  try {
    writeSelectedReviewRoute({ runTemp, result: preparation() });
    assert.throws(() => {
      readSelectedReviewRoute({ runBinding: createRunBindingFromEnv({ ...env('shadow'), GITHUB_RUN_ATTEMPT: '3' }), runTemp });
      spawnCount++;
    }, { message: 'RUN_BINDING_MISMATCH' });
    assert.equal(spawnCount, 0);
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('off mode performs no routing I/O or network request', async () => {
  let networkCalls = 0;
  const result = await prepareRoutingStep({ runBinding: null, env: env('off'), fetchImpl: async () => { networkCalls++; } });
  assert.deepEqual(result, { route: null, decisionRecord: null, egressStatus: 'not_checked' });
  assert.equal(networkCalls, 0);
});

test('routing preparation fails closed when catalog Variables are missing', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-catalog-missing-'));
  const environment = { ...env('shadow'), RUNNER_TEMP: runTemp, TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'test-token' };
  delete environment.OCR_REVIEW_MODEL_CATALOG_JSON;
  delete environment.OCR_REVIEW_MODEL_CATALOG_SHA256;
  try {
    await assert.rejects(prepareRoutingStep({
      env: environment,
      fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
    }), { code: 'REVIEW_MODEL_CATALOG_CONFIG_MISSING' });
  } finally {
    rmSync(runTemp, { recursive: true, force: true });
  }
});

// Runs one off+Decision preparation to verify that the deterministic ceiling skips the provider.
async function withGlobalOptInPreparation(decisionResponse, verify) {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-global-opt-in-'));
  const fixture = certificationFixture();
  const targetRepo = 'justice/repo';
  const targetId = 2;
  const environment = { ...env('off'), DECISION_LLM_ENABLED: 'true', GITHUB_REPOSITORY: 'owner/repo',
    DECISION_LLM_API_URL: 'https://openrouter.ai/api/alpha/decisions', DECISION_LLM_MODEL_ID: 'parallel/decisions-fast:free',
    RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'), BASE_REF: 'main', TARGET_REPO: targetRepo,
    GITHUB_TOKEN: 'target-app-token', CENTRAL_GITHUB_TOKEN: 'central-token', OPENROUTER_API_KEY: 'test-key',
    OCR_LLM_MODEL: 'gemini-3.8-flash' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
  const sha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  let decisionPosts = 0;
  const diagnosticLog = mock.method(console, 'info', () => {});
  const warningLog = mock.method(console, 'warn', () => {});
  try {
    const result = await prepareRoutingStep({ env: environment, trustedInputs: fixture.trust, now: () => '2028-01-01T00:00:00.000Z',
      fetchRepoIdentity: async ({ fullName }) => fullName === targetRepo
        ? { id: targetId, full_name: targetRepo } : { id: 1, full_name: 'owner/repo' },
      readCliIdentity: async () => ({ binarySha256: hash(fixture.binary) }),
      fetchImpl: async (url, options) => {
        if (options.method === 'POST') {
          decisionPosts++;
          assert.equal(url, environment.DECISION_LLM_API_URL);
          assert.equal(JSON.parse(options.body).model, environment.DECISION_LLM_MODEL_ID);
          return decisionResponse();
        }
        return { ok: true, json: async () => ({ id: targetId, full_name: targetRepo, private: true, visibility: 'private' }) };
      },
      runGit: runGitFixture(sha, oldSha, targetRepo),
    });

    assert.equal(decisionPosts, 0);
    assert.equal(result.route.effective_mode, 'off');
    assert.equal(result.route.selected_model_id, 'certified-primary');
    assert.equal(result.route.terminal_model_id, 'gemini-3.8-flash-medium');
    await verify({ result, runTemp, fixture, diagnosticLog, warningLog });
  } finally {
    diagnosticLog.mock.restore();
    warningLog.mock.restore();
    rmSync(runTemp, { recursive: true, force: true });
  }
}

test('explicit routing activation without Decision LLM selects the pinned model and makes no Decision API request', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-decision-disabled-'));
  const fixture = certificationFixture();
  const targetRepo = 'justice/repo';
  let decisionPosts = 0;
  const environment = { ...env('off'), REVIEW_MODEL_ROUTING_ENABLED: 'true', DECISION_LLM_ENABLED: 'false',
    RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'), BASE_REF: 'main', TARGET_REPO: targetRepo,
    GITHUB_TOKEN: 'target-app-token', GITHUB_REPOSITORY: 'owner/repo' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
  try {
    const result = await prepareRoutingStep({
      env: environment,
      trustedInputs: fixture.trust,
      now: () => '2028-01-01T00:00:00.000Z',
      fetchRepoIdentity: async ({ fullName }) => fullName === targetRepo
        ? { id: 2, full_name: targetRepo } : { id: 1, full_name: 'owner/repo' },
      readCliIdentity: async () => ({ binarySha256: hash(fixture.binary) }),
      fetchImpl: async (_url, options) => {
        if (options.method === 'POST') decisionPosts++;
        return { ok: true, json: async () => ({ id: 2, full_name: targetRepo, private: true, visibility: 'private' }) };
      },
      runGit: runGitFixture('a'.repeat(40), 'b'.repeat(40), targetRepo),
    });
    assert.equal(decisionPosts, 0);
    assert.equal(result.route.selected_model_id, 'certified-primary');
    assert.equal(result.route.decision_llm_enabled, false);
    assert.equal(result.route.decision_status, 'disabled');
    assert.equal(result.route.terminal_model_id, null);
    assert.equal(result.decisionRecord.egress_status, 'not_checked');
  } finally {
    rmSync(runTemp, { recursive: true, force: true });
  }
});

test('fixed Floor and Ceiling skip Decision API despite an enabled Decision LLM', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-deterministic-skip-'));
  const fixture = certificationFixture();
  const targetRepo = 'justice/repo';
  let decisionPosts = 0;
  const environment = { ...env('off'), DECISION_LLM_ENABLED: 'true',
    RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'), BASE_REF: 'main', TARGET_REPO: targetRepo,
    GITHUB_TOKEN: 'target-app-token', GITHUB_REPOSITORY: 'owner/repo', OCR_LLM_MODEL: 'gemini-3.8-flash-medium' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
  try {
    const result = await prepareRoutingStep({
      env: environment,
      trustedInputs: fixture.trust,
      now: () => '2028-01-01T00:00:00.000Z',
      fetchRepoIdentity: async ({ fullName }) => fullName === targetRepo
        ? { id: 2, full_name: targetRepo } : { id: 1, full_name: 'owner/repo' },
      readCliIdentity: async () => ({ binarySha256: hash(fixture.binary) }),
      fetchImpl: async (_url, options) => {
        if (options.method === 'POST') decisionPosts++;
        return { ok: true, json: async () => ({ id: 2, full_name: targetRepo, private: true, visibility: 'private' }) };
      },
      runGit: runGitFixture('a'.repeat(40), 'b'.repeat(40), targetRepo),
    });
    assert.equal(decisionPosts, 0);
    assert.equal(result.route.selected_model_id, 'certified-primary');
    assert.equal(result.route.decision_status, 'deterministic_skip');
    assert.equal(result.route.terminal_model_id, 'gemini-3.8-flash-medium');
    assert.equal(result.decisionRecord.decision_latency_ms, null);
    assert.equal(result.decisionRecord.egress_status, 'not_checked');
  } finally {
    rmSync(runTemp, { recursive: true, force: true });
  }
});

test('off mode with the global flag uses pinned models and records a deterministic Decision skip', async () => {
  await withGlobalOptInPreparation(
    () => ({ ok: false, status: 429, text: async () => { throw new Error('PRIVATE_HTTP_BODY'); } }),
    ({ result, runTemp, fixture, diagnosticLog, warningLog }) => {
      const context = JSON.parse(readFileSync(join(runTemp, 'ocr-routing-execution-context.json'), 'utf8'));
      assert.deepEqual(context.certification_refs, []);
      assert.equal(context.cli_inventory_sha256, fixture.trust.index.cli_inventory.sha256);
      assert.equal(context.cli_binary_sha256, hash(fixture.binary));
      assert.equal(result.decisionRecord.decision_llm_enabled, true);
      assert.equal(result.decisionRecord.decision_status, 'deterministic_skip');
      assert.equal(result.route.route_source, 'deterministic_fallback');
      assert.equal(result.egressStatus, 'not_checked');
      const diagnosticLines = diagnosticLog.mock.calls.map(call => call.arguments.join(' '));
      assert.equal(diagnosticLines.length, 0);
      // The fixture maps the fast strategy to a deep model: reported, without blocking the deep route.
      assert.deepEqual(warningLog.mock.calls.map(call => call.arguments.join(' ')), [
        'REVIEW_MODEL_CATALOG_WARNING code=STRATEGY_TIER_MISMATCH strategy=fast',
      ]);
      const explanationPath = join(runTemp, 'ocr-routing', 'route-explanation.json');
      assert.equal(statSync(explanationPath).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(explanationPath, 'utf8')), { ...result.route,
        classification_status: result.decisionRecord.classification_status,
        decision_probabilities: null, decision_confidence: null });
    });
});

test('route explanation records a deterministic skip without fabricating a recommendation', async () => {
  await withGlobalOptInPreparation(
    () => new Response(JSON.stringify({ answers: { review_strategy: { type: 'choice', choice: 'fast',
      probabilities: { fast: 0.9, deep: 0.1 }, confidence: 0.8 } } }), { status: 200 }),
    ({ runTemp }) => {
      const explanation = JSON.parse(readFileSync(join(runTemp, 'ocr-routing', 'route-explanation.json'), 'utf8'));
      assert.equal(explanation.decision_status, 'deterministic_skip');
      assert.equal(explanation.decision_proposal, null);
      assert.equal(explanation.decision_probabilities, null);
      assert.equal(explanation.decision_confidence, null);
      assert.equal(explanation.risk_floor, 'deep');
      assert.equal(explanation.strategy_ceiling, 'deep');
      assert.equal(explanation.selected_strategy, 'deep');
      assert.equal(explanation.route_source, 'deterministic_fallback');
      assert.doesNotMatch(JSON.stringify(explanation), /test-key|target-app-token|central-token|src\/example/);
    });
});

test('shadow reports a misaligned catalog although it resolves no model', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-shadow-alignment-'));
  const catalog = { ...catalogFixture, strategies: { ...catalogFixture.strategies, fast: catalogFixture.strategies.deep } };
  const warningLog = mock.method(console, 'warn', () => {});
  try {
      const environment = { ...env('shadow'), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'), BASE_REF: 'main', TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'test-token' };
      writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
      const trust = trustedInputs('shadow', { catalogSha256: reviewModelCatalogSha256(catalog) });
      const result = await prepareRoutingStep({ env: environment, now: () => '2026-01-01T00:00:00.000Z',
        trustedInputs: { ...trust, catalog,
          fetchCurrentAuthorization: async () => ({ registry: trust.registry, operationalDossiers: trust.operationalDossiers }) },
      fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
      fetchImpl: async () => ({ ok: true, json: async () => ({ id: 1, full_name: 'owner/repo', private: true, visibility: 'private' }) }),
      runGit: runGitFixture('a'.repeat(40), 'b'.repeat(40)) });
    assert.deepEqual(warningLog.mock.calls.map(call => call.arguments.join(' ')),
      ['REVIEW_MODEL_CATALOG_WARNING code=STRATEGY_TIER_MISMATCH strategy=fast']);
    assert.equal(result.route.effective_mode, 'shadow');
    assert.equal(result.route.selected_model_id, null);
    assert.deepEqual(result.route.fallback_models, []);
  } finally {
    warningLog.mock.restore();
    rmSync(runTemp, { recursive: true, force: true });
  }
});

for (const mode of ['shadow', 'enforce']) {
  test(`${mode} prepares a run-bound route and decision without a Decision API call when nothing is reviewable`, async () => {
    const runTemp = mkdtempSync(join(tmpdir(), `ocr-routing-${mode}-`));
    let networkCalls = 0;
    let evidenceReads = 0;
    let cliLookups = 0;
    let identityGets = 0;
    try {
      const environment = { ...env(mode), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'), BASE_REF: 'main', TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'test-token' };
      const trust = trustedInputs(mode);
      writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [] }));
      const result = await prepareRoutingStep({
        env: environment,
        trustedInputs: { ...trust, readEvidence: () => { evidenceReads++; throw new Error('unexpected evidence read'); } },
        now: () => '2026-01-01T00:00:00.000Z',
        readCliIdentity: () => { cliLookups++; throw new Error('unexpected CLI lookup'); },
        fetchRepoIdentity: async () => { identityGets++; return { id: 1, full_name: 'owner/repo' }; },
        fetchImpl: async (_url, options) => {
          networkCalls++;
          assert.equal(options.method, 'GET');
          return { ok: true, json: async () => ({ id: 1, full_name: 'owner/repo', private: true, visibility: 'private' }) };
        },
        runGit: async (_command, args) => {
          if (args[0] === 'config') return Buffer.from('https://github.com/owner/repo.git\n');
          if (args[0] === 'rev-parse') return Buffer.from(`${'a'.repeat(40)}\n`);
          if (args[0] === 'merge-base') return Buffer.from(`${'b'.repeat(40)}\n`);
          return Buffer.alloc(0);
        },
      });
      assert.equal(networkCalls, 0);
      assert.equal(evidenceReads, 0);
      assert.equal(cliLookups, 0);
      assert.equal(identityGets, 2);
      assert.equal(result.route.decision_status, 'not_requested');
      assert.equal(result.decisionRecord.effective_mode, mode);
      assert.equal(existsSync(join(runTemp, 'ocr-selected-route.json')), true);
      assert.equal(existsSync(join(runTemp, 'ocr-routing', 'decision.json')), true);
      assert.equal(statSync(join(runTemp, 'ocr-selected-route.json')).mode & 0o777, 0o600);
      assert.equal(statSync(join(runTemp, 'ocr-routing', 'decision.json')).mode & 0o777, 0o600);
      const snapshot = readFileSync(join(runTemp, 'ocr-routing', 'review-model-catalog.json'), 'utf8');
      assert.equal(snapshot, canonicalizeReviewModelCatalog(trust.catalog));
      assert.equal(reviewModelCatalogSha256(JSON.parse(snapshot)), trust.catalogSha256);
      assert.equal(statSync(join(runTemp, 'ocr-routing', 'review-model-catalog.json')).mode & 0o777, 0o600);
      assert.equal(JSON.parse(readFileSync(join(runTemp, 'ocr-routing-state.json'), 'utf8')).owner_approval_ref, null);
    } finally { rmSync(runTemp, { recursive: true, force: true }); }
  });
}

test('mixed plan/spec-only review targets do not issue a Decision API request', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-mixed-empty-'));
  const specPath = 'docs/superpowers/specs/example.md';
  const binaryPath = 'assets/image.png';
  let decisionPosts = 0;
  try {
    const environment = {
      ...env('shadow'),
      DECISION_LLM_ENABLED: 'true',
      RUNNER_TEMP: runTemp,
      OCR_PREVIEW_PATH: join(runTemp, 'preview.json'),
      BASE_REF: 'main',
      TARGET_REPO: 'owner/repo',
      GITHUB_TOKEN: 'test-token',
      OPENROUTER_API_KEY: 'test-key',
    };
    writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({
      reviewable_files: [{ path: specPath }],
      excluded_files: [{ path: binaryPath, exclude_reason: 'unsupported_ext' }],
    }));
    const head = 'a'.repeat(40);
    const base = 'b'.repeat(40);
    const trust = trustedInputs('shadow');
    const result = await prepareRoutingStep({
      env: environment,
      trustedInputs: { ...trust, egressPolicy: allowedEgressPolicyFixture },
      now: () => '2026-01-01T00:00:00.000Z',
      fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
      fetchImpl: async (_url, options) => {
        if (options.method === 'POST') {
          decisionPosts++;
          throw new Error('Decision API must not be called for an empty effective review scope');
        }
        return { ok: true, json: async () => ({ id: 1, full_name: 'owner/repo', private: true, visibility: 'private' }) };
      },
      runGit: async (_command, args) => {
        if (args[0] === 'config') return Buffer.from('https://github.com/owner/repo.git\n');
        if (args[0] === 'rev-parse') return Buffer.from(`${head}\n`);
        if (args[0] === 'merge-base') return Buffer.from(`${base}\n`);
        if (args.includes('--name-status')) return Buffer.from(`M\0${specPath}\0M\0${binaryPath}\0`);
        if (args.includes('--numstat')) return Buffer.from(`1\t0\t${specPath}\0-\t-\t${binaryPath}\0`);
        if (args.includes('--raw')) return Buffer.from([
          `:100644 100644 ${base} ${head} M\0${specPath}\0`,
          `:100644 100644 ${base} ${head} M\0${binaryPath}\0`,
        ].join(''));
        return Buffer.alloc(0);
      },
    });

    assert.equal(decisionPosts, 0);
    assert.equal(result.route.reviewable_file_count, 0);
    assert.equal(result.route.decision_status, 'not_requested');
    assert.equal(result.decisionRecord.reviewable_file_count, 0);
  } finally {
    rmSync(runTemp, { recursive: true, force: true });
  }
});

test('checkout identity is independent of matching dispatch and CHECKOUT_REPO values', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-checkout-mismatch-'));
  let decisionPosts = 0;
  try {
    const environment = { ...env('shadow'), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'), BASE_REF: 'main', TARGET_REPO: 'owner/repo', CHECKOUT_REPO: 'https://github.com/owner/repo.git', GITHUB_TOKEN: 'test-token' };
    writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [] }));
    await assert.rejects(prepareRoutingStep({
      env: environment,
      trustedInputs: trustedInputs('shadow'),
      now: () => '2026-01-01T00:00:00.000Z',
      fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
      fetchImpl: async (_url, options) => { if (options.method === 'POST') decisionPosts++; return { ok: true, json: async () => ({ id: 1, full_name: 'owner/repo', private: true, visibility: 'private' }) }; },
      runGit: async (_command, args) => {
        if (args[0] === 'config') return Buffer.from('https://github.com/other/repo.git\n');
        if (args[0] === 'rev-parse') return Buffer.from(`${'a'.repeat(40)}\n`);
        if (args[0] === 'merge-base') return Buffer.from(`${'b'.repeat(40)}\n`);
        return Buffer.alloc(0);
      },
    }), { message: 'CHECKOUT_IDENTITY_MISMATCH' });
    assert.equal(decisionPosts, 0);
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('denied startup aborts before routing writes, Decision POST, or model evidence reads', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-denied-'));
  const counters = { decisionPosts: 0, routingWrites: 0, modelEvidenceReads: 0 };
  const environment = { ...env('enforce'), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'),
    BASE_REF: 'main', TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'test-token' };
  try {
    writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
    await assert.rejects(prepareRoutingStep({ env: environment,
      trustedInputs: { ...trustedInputs('enforce'), registry: {} }, now: () => '2026-01-01T00:00:00.000Z',
      fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
      readEvidence: () => { counters.modelEvidenceReads++; throw new Error('unexpected evidence read'); },
      readCliIdentity: () => { throw new Error('unexpected CLI lookup'); },
      fetchImpl: async (_url, options) => { if (options.method === 'POST') counters.decisionPosts++; return { ok: true, json: async () => ({ id: 1, full_name: 'owner/repo' }) }; },
      fs: { readFileSync, writeFileSync: (...args) => { counters.routingWrites++; return writeFileSync(...args); },
        chmodSync: (...args) => { counters.routingWrites++; return chmodSync(...args); } },
      runGit: async (_command, args) => args[0] === 'config' ? 'https://github.com/owner/repo.git\n' : `${'a'.repeat(40)}\n`,
    }), { code: 'ROUTING_ACTIVATION_DENIED' });
    assert.deepEqual(counters, { decisionPosts: 0, routingWrites: 0, modelEvidenceReads: 0 });
    assert.deepEqual(readdirSync(runTemp), ['preview.json']);
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('production trusted-input defaults deny cleanly when the central registry has no activation', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ocr-routing-default-deny-'));
  const oldCwd = process.cwd();
  const selfRepo = join(workspace, 'self-repo');
  createCentralCheckout(selfRepo, { schema_version: '1', approvals: [], activations: [], revoked_refs: [] });
  const runTemp = join(workspace, 'runner-temp');
  mkdirSync(runTemp);
  const environment = { ...env('shadow'), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'),
    BASE_REF: 'main', TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'test-token', SELF_REPO_PATH: 'self-repo' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [] }));
  try {
    process.chdir(workspace);
    await assert.rejects(prepareRoutingStep({ env: environment,
      now: () => '2026-01-01T00:00:00.000Z', fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
      fetchCurrentAuthorization: async () => ({ registry: { schema_version: '1', approvals: [], activations: [], revoked_refs: [] }, operationalDossiers: {} }),
      listTrackedPaths: () => CENTRAL_MANIFEST_PATHS }),
    { code: 'ROUTING_ACTIVATION_DENIED' });
  } finally { process.chdir(oldCwd); rmSync(workspace, { recursive: true, force: true }); }
});

test('default path denies central authority fetch failure even with a populated pinned registry', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ocr-routing-authority-denied-'));
  const oldCwd = process.cwd();
  const selfRepo = join(workspace, 'self-repo');
  createCentralCheckout(selfRepo, { schema_version: '1', approvals: [{ ref: 'OWNER-PINNED' }], activations: [], revoked_refs: [] });
  const runTemp = join(workspace, 'runner-temp');
  mkdirSync(runTemp);
  const environment = { ...env('shadow'), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'),
    BASE_REF: 'main', TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'target-app-token', CENTRAL_GITHUB_TOKEN: 'central-token', SELF_REPO_PATH: 'self-repo' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [] }));
  let centralToken;
  const identityTokens = new Map();
  try {
    process.chdir(workspace);
    await assert.rejects(prepareRoutingStep({ env: environment,
      now: () => '2026-01-01T00:00:00.000Z',
      fetchCurrentAuthorization: async options => {
        centralToken = options.token;
        assert.equal(options.centralRepoId, 2);
        assert.equal(options.centralRepoFullName, 'central-org/central-repo');
        return { reason: 'ROUTING_AUTHORITY_UNAVAILABLE' };
      },
      fetchImpl: async (url, options) => {
        const fullName = decodeURIComponent(url.slice('https://api.github.com/repos/'.length));
        identityTokens.set(fullName, options.headers.Authorization);
        return { ok: true, json: async () => ({ id: fullName === 'owner/repo' ? 1 : 2, full_name: fullName }) };
      },
      listTrackedPaths: () => CENTRAL_MANIFEST_PATHS }), { code: 'ROUTING_ACTIVATION_DENIED' });
    assert.equal(centralToken, 'central-token');
    assert.equal(identityTokens.get('owner/repo'), 'Bearer target-app-token');
    assert.equal(identityTokens.get('central-org/central-repo'), 'Bearer central-token');
  } finally { process.chdir(oldCwd); rmSync(workspace, { recursive: true, force: true }); }
});

test('enforce preparation uses a verified certification bundle end to end', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-certified-'));
  const fixture = certificationFixture();
  const environment = { ...env('enforce'), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'),
    BASE_REF: 'main', TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'test-token', OPENROUTER_API_KEY: 'test-key' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
  const sha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  let contextWrites = 0;
  const fileSystem = { readFileSync, lstatSync, linkSync, unlinkSync,
    writeFileSync: (path, ...args) => { if (String(path).includes('routing-execution-context')) contextWrites++; return writeFileSync(path, ...args); },
    chmodSync };
  try {
    const result = await prepareRoutingStep({ env: environment, fs: egressPolicyFs(fileSystem), trustedInputs: fixture.trust,
      now: () => fixture.now, fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
      readCliIdentity: async () => ({ binarySha256: hash(fixture.binary) }),
      fetchImpl: async (_url, options) => options.method === 'POST'
        ? { ok: false, status: 503 }
        : { ok: true, json: async () => ({ id: 1, full_name: 'owner/repo', private: false, visibility: 'public' }) },
      runGit: runGitFixture(sha, oldSha),
    });
    assert.equal(result.route.selected_model_id, 'certified-primary');
    assert.deepEqual(result.route.fallback_models, ['certified-fallback']);
    assert.equal(contextWrites, 1);
    assert.equal(existsSync(join(runTemp, 'ocr-routing-execution-context.json')), true);
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('default enforce preparation loads and verifies evidence from central config routing-evidence', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ocr-routing-default-evidence-'));
  const oldCwd = process.cwd();
  const selfRepo = join(workspace, 'self-repo');
  const runTemp = join(workspace, 'runner-temp');
  mkdirSync(runTemp);
  const fixture = certificationFixture();
  const now = fixture.now;
  const certificationIndex = {
    ...fixture.trust.index,
    certifications: fixture.trust.index.certifications.map(entry => ({ ...entry, path: `routing-evidence/${entry.path}` })),
    cli_inventory: { ...fixture.trust.index.cli_inventory, path: `routing-evidence/${fixture.trust.index.cli_inventory.path}` },
  };
  const pinnedRegistry = { schema_version: '1', approvals: [], activations: [], revoked_refs: [] };
  createCentralCheckout(selfRepo, pinnedRegistry, { catalog: catalogFixture, index: certificationIndex,
    egressPolicy: allowedEgressPolicyFixture });
  const configRoot = join(selfRepo, '.github/workflows/config');
  const policySha256 = `sha256:${hash(readFileSync(join(configRoot, 'decision-egress-policy.json')))}`;
  const catalogSha256 = reviewModelCatalogSha256(fixture.trust.catalog);
  const sourceManifestSha256 = hashRoutingSourceManifest({ trustedRoot: selfRepo,
    readFile: (path, root) => readFileSync(join(root, path)), listTrackedPaths: () => CENTRAL_MANIFEST_PATHS });
  const startup = trustedInputs('enforce', { policySha256, catalogSha256, sourceManifestSha256 });
  const modelApprovals = fixture.trust.registry.approvals.slice(7);
  fixture.trust.registry.approvals = [...startup.registry.approvals, ...modelApprovals];
  fixture.trust.registry.activations = startup.registry.activations;
  fixture.trust.operationalDossiers = startup.operationalDossiers;
  writeFileSync(join(configRoot, 'routing-authorization.json'), JSON.stringify(fixture.trust.registry));
  const evidenceRoot = join(configRoot, 'routing-evidence');
  for (const [path, bytes] of fixture.evidence) writeFileSync(join(evidenceRoot, path), bytes);
  const environment = { ...env('enforce'), GITHUB_REPOSITORY: 'owner/repo', SELF_REPO_PATH: 'self-repo',
    OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(fixture.trust.catalog),
    OCR_REVIEW_MODEL_CATALOG_SHA256: catalogSha256,
    RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'), BASE_REF: 'main', TARGET_REPO: 'owner/repo',
    GITHUB_TOKEN: 'target-app-token', CENTRAL_GITHUB_TOKEN: 'central-token', OPENROUTER_API_KEY: 'test-key' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
  const sha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  try {
    process.chdir(workspace);
    const result = await prepareRoutingStep({ env: environment, now: () => now,
      fetchRepoIdentity: async ({ fullName }) => ({ id: 1, full_name: fullName }),
      fetchCurrentAuthorization: async () => ({ registry: fixture.trust.registry, operationalDossiers: fixture.trust.operationalDossiers }),
      readCliIdentity: async () => ({ binarySha256: hash(fixture.binary) }),
      fetchImpl: async (_url, options) => options.method === 'POST'
        ? { ok: false, status: 503 }
        : { ok: true, json: async () => ({ id: 1, full_name: 'owner/repo', private: false, visibility: 'public' }) },
      execGit: (command, args, options) => {
        assert.equal(command, '/usr/bin/git');
        assert.deepEqual(args, ['-C', selfRepo, 'ls-files', '-z']);
        assert.deepEqual(options, { encoding: 'utf8' });
        return `${CENTRAL_MANIFEST_PATHS.join('\0')}\0`;
      },
      runGit: runGitFixture(sha, oldSha),
    });
    assert.equal(result.route.selected_model_id, 'certified-primary');
    assert.deepEqual(result.route.fallback_models, ['certified-fallback']);
    assert.equal(existsSync(join(runTemp, 'ocr-routing-execution-context.json')), true);
  } finally { process.chdir(oldCwd); rmSync(workspace, { recursive: true, force: true }); }
});

test('enforce preparation rejects omitted model certification evidence before Decision POST', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-evidence-omitted-'));
  const fixture = certificationFixture();
  fixture.trust.index.certifications = [];
  const environment = { ...env('enforce'), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'),
    BASE_REF: 'main', TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'test-token', OPENROUTER_API_KEY: 'test-key' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
  let decisionPosts = 0;
  const sha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  try {
    await assert.rejects(prepareRoutingStep({ env: environment, trustedInputs: fixture.trust,
      now: () => fixture.now, fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
      readCliIdentity: async () => ({ binarySha256: hash(fixture.binary) }),
      fetchImpl: async (_url, options) => {
        if (options.method === 'POST') decisionPosts++;
        return options.method === 'POST' ? { ok: false, status: 503 }
          : { ok: true, json: async () => ({ id: 1, full_name: 'owner/repo', private: false, visibility: 'public' }) };
      },
      runGit: runGitFixture(sha, oldSha),
    }), { message: 'REVIEW_CERTIFICATION_INVALID' });
    assert.equal(decisionPosts, 0);
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('shadow startup revocation is re-evaluated before a Decision POST', async () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-shadow-revoked-'));
  const trust = trustedInputs('shadow');
  trust.egressPolicy = allowedEgressPolicyFixture;
  const environment = { ...env('shadow'), RUNNER_TEMP: runTemp, OCR_PREVIEW_PATH: join(runTemp, 'preview.json'),
    BASE_REF: 'main', TARGET_REPO: 'owner/repo', GITHUB_TOKEN: 'test-token', OPENROUTER_API_KEY: 'test-key' };
  writeFileSync(environment.OCR_PREVIEW_PATH, JSON.stringify({ reviewable_files: [{ path: 'src/example.js' }] }));
  let decisionPosts = 0;
  let freshReads = 0;
  const sha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  try {
    await assert.rejects(prepareRoutingStep({ env: environment, fs: egressPolicyFs(), trustedInputs: { ...trust,
      fetchCurrentAuthorization: async () => { freshReads++; return { registry: {}, operationalDossiers: {} }; } },
      now: () => '2026-01-01T00:00:00.000Z', fetchRepoIdentity: async () => ({ id: 1, full_name: 'owner/repo' }),
      fetchImpl: async (_url, options) => {
        if (options.method === 'POST') decisionPosts++;
        return { ok: true, json: async () => ({ id: 1, full_name: 'owner/repo', private: false, visibility: 'public' }) };
      },
      runGit: runGitFixture(sha, oldSha),
    }), { code: 'ROUTING_ACTIVATION_DENIED' });
    assert.equal(freshReads, 1);
    assert.equal(decisionPosts, 0);
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('route v2 preserves the raw decision proposal and deterministic strategy ceiling', () => {
  const serialized = serializeSelectedReviewRoute({
    route: {
      status: 'prepared',
      reviewableCount: 1,
      decisionProposal: 'deep',
      riskFloor: 'fast',
      strategyCeiling: 'fast',
      selectedStrategy: 'fast',
      proposedStrategy: 'fast',
      selectedReviewModel: 'model-fast',
      fallbackModels: [],
      routeSource: 'deterministic_fallback',
      decisionStatus: 'succeeded',
    },
    runBinding: createRunBindingFromEnv(env('enforce')),
    policyVersions: { policyVersion: '1.0.0', modelCatalogVersion: '1.2.0' },
  });
  assert.equal(serialized.schema_version, 2);
  assert.equal(serialized.decision_proposal, 'deep');
  assert.equal(serialized.risk_floor, 'fast');
  assert.equal(serialized.strategy_ceiling, 'fast');
  assert.equal(serialized.proposed_strategy, 'fast');
  assert.throws(() => loadRouteFromFile('unused', {
    readFileSync: () => JSON.stringify({ ...serialized, strategy_ceiling: 'deep' }),
  }), error => error.message === 'ROUTE_SCHEMA_INVALID');
});

test('route v2 rejects a non-string head SHA even when its string coercion is valid', () => {
  assert.throws(() => loadRouteFromFile('unused', {
    readFileSync: () => JSON.stringify({ ...route(), head_sha: ['a'.repeat(40)] }),
  }), error => error.message === 'ROUTE_SCHEMA_INVALID');
});
