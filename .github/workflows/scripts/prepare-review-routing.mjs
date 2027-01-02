import { isCredentialShapedModelId } from './credential-shaped-model-id.mjs';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPRFeatures } from './extract-pr-review-features.mjs';
import { assertGlmCanaryScope } from './review-glm-canary.mjs';
import { classifyPRRisk } from './classify-pr-review-risk.mjs';
import { buildDecisionState } from './build-decision-state.mjs';
import { authorizeDecisionEgress } from './authorize-decision-egress.mjs';
import { readCheckoutIdentity } from './read-checkout-identity.mjs';
import { requestReviewDecision, formatDecisionDiagnostic } from './decision-provider.mjs';
import { selectReviewRoute } from './select-review-model.mjs';
import { findCatalogAlignmentIssues } from './review-model-catalog-metadata.mjs';
import { createRunBindingFromEnv as createCanonicalRunBindingFromEnv, assertRunBindingValid, assertRunBindingEquals, assertSerializedRunBindingMatches } from './ocr-run-binding.mjs';
import { createRoutingDecisionRecord, writeRoutingDecision } from './ocr-routing-audit.mjs';
import { evaluateRoutingStartup, fetchCurrentRoutingAuthorization, hashRoutingSourceManifest } from './routing-authorization.mjs';
import { loadVerifiedCertification, loadPinnedCliInventory, readInstalledCliIdentity } from './load-review-certification.mjs';
import { readRoutingExecutionContext, writeRoutingExecutionContext, revalidateRoutingExecutionContext } from './routing-execution-context.mjs';
import { canonicalizeReviewModelCatalog, loadReviewModelCatalogFromEnv, reviewModelCatalogSha256 } from './review-model-catalog-source.mjs';
import { normalizeAntigravityModel } from './antigravity-host.mjs';

const ROUTE_KEYS = Object.freeze([
  'schema_version', 'workflow_run_id', 'run_attempt', 'head_sha', 'effective_mode', 'decision_llm_enabled', 'status',
  'reviewable_file_count', 'proposed_strategy', 'decision_proposal', 'risk_floor', 'strategy_ceiling',
  'selected_strategy', 'selected_model_id', 'fallback_models', 'terminal_model_id', 'route_source',
  'decision_status', 'policy_version', 'model_catalog_version',
]);
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const STRATEGIES = ['fast', 'deep', null];
const DECISION_STATUSES = ['succeeded', 'unavailable', 'not_requested', 'invalid_response', 'disabled', 'deterministic_skip'];
const ROUTE_SOURCES = ['model_decision', 'deterministic_fallback', 'not_requested'];
const ROUTE_STATUSES = ['prepared', 'no_reviewable_files', 'degraded', 'blocked'];
const writtenRoutes = new Set();
const activationDenied = (stage = null) => {
  const error = Object.assign(new Error('ROUTING_ACTIVATION_DENIED'), { code: 'ROUTING_ACTIVATION_DENIED' });
  if (stage) error.stage = stage;
  throw error;
};

function routeError() { throw new Error('ROUTE_SCHEMA_INVALID'); }
function plainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function modelId(value, nullable = false) {
  if (nullable && value === null) return;
  if (typeof value !== 'string' || value.length > 128 || !MODEL_ID.test(value) || /[\r\n]/.test(value)) routeError();
}

function validateRoute(value) {
  if (!plainRecord(value)) routeError();
  const keys = Reflect.ownKeys(value);
  if (keys.length !== ROUTE_KEYS.length || keys.some(key => typeof key !== 'string' || !ROUTE_KEYS.includes(key) || value[key] === undefined)) routeError();
  if (value.schema_version !== 2 || !['off', 'shadow', 'enforce'].includes(value.effective_mode)
       || typeof value.decision_llm_enabled !== 'boolean' ||
       (value.effective_mode === 'off' && !value.decision_llm_enabled
         && !['disabled', 'deterministic_skip'].includes(value.decision_status)
         && !(value.reviewable_file_count === 0 && value.decision_status === 'not_requested')) || !ROUTE_STATUSES.includes(value.status) ||
      typeof value.workflow_run_id !== 'string' || !/^[1-9][0-9]{0,31}$/.test(value.workflow_run_id) || !Number.isSafeInteger(value.run_attempt) || value.run_attempt < 1 ||
      typeof value.head_sha !== 'string' || !/^[a-f0-9]{40}$/.test(value.head_sha) ||
      !Number.isSafeInteger(value.reviewable_file_count) || value.reviewable_file_count < 0 ||
      !STRATEGIES.includes(value.selected_strategy) || !STRATEGIES.includes(value.proposed_strategy) ||
      !STRATEGIES.includes(value.decision_proposal) || !STRATEGIES.includes(value.risk_floor) || !STRATEGIES.includes(value.strategy_ceiling) ||
      !DECISION_STATUSES.includes(value.decision_status) || !ROUTE_SOURCES.includes(value.route_source)) routeError();
  if (value.risk_floor !== value.strategy_ceiling ||
      (value.reviewable_file_count > 0 && value.risk_floor === null) ||
      (value.reviewable_file_count === 0 && (value.decision_proposal !== null || value.risk_floor !== null || value.strategy_ceiling !== null)) ||
      (value.decision_status === 'succeeded') !== (value.decision_proposal !== null) ||
      (value.strategy_ceiling === 'fast' && (value.proposed_strategy === 'deep' || value.selected_strategy === 'deep')) ||
       (value.risk_floor === 'deep' &&
          (value.proposed_strategy !== 'deep' || value.selected_strategy === 'fast'))) routeError();
  if ((value.decision_status === 'disabled' && value.decision_llm_enabled)
      || (value.decision_status === 'deterministic_skip' && !value.decision_llm_enabled)
      || (['disabled', 'deterministic_skip'].includes(value.decision_status)
        && value.reviewable_file_count === 0)) routeError();
  modelId(value.selected_model_id, true);
  if (!Array.isArray(value.fallback_models) || value.fallback_models.length > 16 || new Set(value.fallback_models).size !== value.fallback_models.length) routeError();
  for (const fallback of value.fallback_models) modelId(fallback);
  if (value.effective_mode === 'off' && value.decision_llm_enabled) {
    modelId(value.terminal_model_id);
    if (isCredentialShapedModelId(value.terminal_model_id)) routeError();
  } else if (value.terminal_model_id !== null) routeError();
  for (const key of ['policy_version', 'model_catalog_version']) {
    if (typeof value[key] !== 'string' || value[key].length < 1 || value[key].length > 128 || /[\r\n]/.test(value[key])) routeError();
  }
  if (value.effective_mode === 'shadow' && (value.selected_model_id !== null || value.fallback_models.length !== 0 || value.selected_strategy !== null)) routeError();
  if ((value.effective_mode === 'enforce' || value.effective_mode === 'off') && value.reviewable_file_count > 0 && value.selected_model_id === null) routeError();
  if (value.status === 'no_reviewable_files' && value.reviewable_file_count !== 0) routeError();
  if (value.route_source === 'not_requested' && value.reviewable_file_count !== 0) routeError();
  return value;
}


// Fixed vocabulary only. Selection still fails closed on its own; this surfaces a
// misaligned catalog before a change that depends on the broken strategy arrives.
function reportCatalogAlignment(catalog) {
  try {
    const quotaPools = JSON.parse(fs.readFileSync(new URL('../config/review-model-quota-pools.json', import.meta.url), 'utf8'));
    const { errors, warnings } = findCatalogAlignmentIssues(catalog, { quotaPools });
    for (const { code, strategy } of [...errors, ...warnings]) {
      console.warn(`REVIEW_MODEL_CATALOG_WARNING code=${code} strategy=${strategy}`);
    }
  } catch {
    console.warn('REVIEW_MODEL_CATALOG_WARNING code=ALIGNMENT_UNCHECKED');
  }
}

function writeCatalogSnapshot({ runTemp, catalog, catalogSha256, fileSystem }) {
  const canonicalJson = canonicalizeReviewModelCatalog(catalog);
  if (reviewModelCatalogSha256(catalog) !== catalogSha256) throw new Error('REVIEW_MODEL_CATALOG_HASH_MISMATCH');
  const directory = join(runTemp, 'ocr-routing');
  const path = join(directory, 'review-model-catalog.json');
  (fileSystem.mkdirSync ?? fs.mkdirSync)(directory, { recursive: true, mode: 0o700 });
  fileSystem.writeFileSync(path, canonicalJson, { mode: 0o600, flag: 'wx' });
  (fileSystem.chmodSync ?? fs.chmodSync)(path, 0o600);
}

export function createRunBindingFromEnv(env) {
  const binding = createCanonicalRunBindingFromEnv(env);
  return Object.freeze(binding);
}

// Keep the shared Task 4 codec as the only authority for runner identity.
export function loadRouteFromFile(path, fileSystem = fs) {
  let route;
  try { route = JSON.parse(fileSystem.readFileSync(path, 'utf8')); } catch { throw new Error('ROUTE_FILE_INVALID'); }
  validateRoute(route);
  return Object.freeze({ ...route, fallback_models: route.fallback_models === null || route.fallback_models === undefined ? route.fallback_models : Object.freeze([...route.fallback_models]) });
}

export function serializeSelectedReviewRoute({ route, runBinding, policyVersions }) {
  assertRunBindingValid(runBinding);
  if (!plainRecord(route) || !plainRecord(policyVersions)) routeError();
  const serialized = {
    schema_version: 2,
    workflow_run_id: runBinding.workflowRunId,
    run_attempt: runBinding.runAttempt,
    head_sha: runBinding.headSha,
    effective_mode: runBinding.mode,
    decision_llm_enabled: runBinding.decisionLlmEnabled ?? false,
    status: route.status,
    reviewable_file_count: route.reviewableCount,
    proposed_strategy: route.proposedStrategy,
    decision_proposal: route.decisionProposal ?? null,
    risk_floor: route.riskFloor ?? null,
    strategy_ceiling: route.strategyCeiling ?? null,
    selected_strategy: route.selectedStrategy,
    selected_model_id: route.selectedModelId ?? route.selectedReviewModel ?? null,
    fallback_models: runBinding.mode === 'shadow' ? [] : [...route.fallbackModels],
    terminal_model_id: runBinding.mode === 'off' && runBinding.decisionLlmEnabled === true
      ? route.terminalModelId : null,
    route_source: route.routeSource,
    decision_status: route.decisionStatus,
    policy_version: policyVersions.policyVersion,
    model_catalog_version: policyVersions.modelCatalogVersion,
  };
  validateRoute(serialized);
  return Object.freeze({ ...serialized, fallback_models: Object.freeze([...serialized.fallback_models]) });
}


export function readSelectedReviewRoute({ runBinding, runTemp, fs: fileSystem = fs }) {
  assertRunBindingValid(runBinding);
  const route = loadRouteFromFile(join(runTemp, 'ocr-selected-route.json'), fileSystem);
  assertSerializedRunBindingMatches(runBinding, route);
  assertRunBindingEquals(runBinding, { workflowRunId: route.workflow_run_id, runAttempt: route.run_attempt,
    headSha: route.head_sha, mode: route.effective_mode, decisionLlmEnabled: route.decision_llm_enabled });
  return route;
}

export function writeSelectedReviewRoute({ runTemp, result, fs: fileSystem = fs }) {
  const route = serializeSelectedReviewRoute(result);
  const path = join(runTemp, 'ocr-selected-route.json');
  if (writtenRoutes.has(path)) throw new Error('ROUTE_ALREADY_WRITTEN');
  fileSystem.writeFileSync(path, `${JSON.stringify(route)}\n`, { mode: 0o600, flag: 'wx' });
  fileSystem.chmodSync(path, 0o600);
  writtenRoutes.add(path);
}

export async function prepareRoutingStep({ runBinding, env, fs: fileSystem = fs, fetchImpl = fetch, runGit,
  trustedInputs = {}, now = () => new Date().toISOString(), readEvidence, readCliIdentity, fetchRepoIdentity, execGit = execFileSync,
  fetchCurrentAuthorization = fetchCurrentRoutingAuthorization, listTrackedPaths, glmCanary = false }) {
  const decisionLlmEnabled = env?.DECISION_LLM_ENABLED === 'true';
  const reviewModelRoutingEnabled = env?.REVIEW_MODEL_ROUTING_ENABLED === 'true';
  const globalOptIn = env?.DECISION_ROUTING_MODE === 'off' && decisionLlmEnabled;
  const offModeRoutingEnabled = env?.DECISION_ROUTING_MODE === 'off' && (decisionLlmEnabled || reviewModelRoutingEnabled);
  if (env?.DECISION_ROUTING_MODE === 'off' && !offModeRoutingEnabled) return { route: null, decisionRecord: null, egressStatus: 'not_checked' };
  const binding = runBinding ?? createRunBindingFromEnv(env);
  assertRunBindingValid(binding);
  if ((!offModeRoutingEnabled && !['shadow', 'enforce'].includes(binding.mode)) || env?.DECISION_ROUTING_MODE !== binding.mode
    || (binding.decisionLlmEnabled ?? false) !== decisionLlmEnabled
    || (binding.reviewModelRoutingEnabled ?? false) !== reviewModelRoutingEnabled) throw new Error('RUN_BINDING_MISMATCH');
  if (typeof env.TARGET_REPO !== 'string' || !env.TARGET_REPO || typeof env.GITHUB_TOKEN !== 'string' || !env.GITHUB_TOKEN) activationDenied();
  const centralToken = env.CENTRAL_GITHUB_TOKEN || env.GITHUB_TOKEN;
  const repoFullName = env.TARGET_REPO;
  const identityLoader = fetchRepoIdentity ?? (async ({ fullName = repoFullName,
    token = fullName.toLowerCase() === repoFullName.toLowerCase() ? env.GITHUB_TOKEN : centralToken } = {}) => {
    try {
      const response = await fetchImpl(`https://api.github.com/repos/${fullName}`, {
        method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000),
      });
      if (!response?.ok) activationDenied();
      const identity = await response.json();
      if (!Number.isSafeInteger(identity?.id) || identity.id < 1 || identity.full_name !== fullName) activationDenied();
      return identity;
    } catch {
      activationDenied();
    }
  });
  const repoIdentity = await identityLoader({ fullName: repoFullName, token: env.GITHUB_TOKEN });
  const centralFullName = trustedInputs.centralRepoFullName ?? env.GITHUB_REPOSITORY ?? repoIdentity.full_name;
  let centralIdentity;
  if (trustedInputs.centralRepoId) {
    centralIdentity = { id: trustedInputs.centralRepoId, full_name: centralFullName };
  } else if (centralFullName.toLowerCase() === repoIdentity.full_name.toLowerCase()) {
    centralIdentity = repoIdentity;
  } else {
    centralIdentity = await identityLoader({ fullName: centralFullName, token: centralToken });
  }
  const authorityParams = { centralRepoId: centralIdentity.id, centralRepoFullName: centralIdentity.full_name,
    protectedRef: trustedInputs.protectedRef ?? 'master', token: centralToken, fetchImpl, now: now() };
  const trustedKeys = ['registry', 'operationalDossiers', 'policySha256', 'catalogSha256',
    'sourceManifestSha256', 'readEvidence', 'readCliIdentity', 'index', 'catalog', 'riskPolicy', 'egressPolicy'];
  const hasCompleteTrustedInputs = trustedKeys.every(key => Object.hasOwn(trustedInputs, key))
    && typeof trustedInputs.readEvidence === 'function' && typeof trustedInputs.readCliIdentity === 'function';
  let inputs = trustedInputs;
  if (!hasCompleteTrustedInputs) {
    const existsSync = fileSystem.existsSync ?? fs.existsSync;
    const selfRepoPath = env.SELF_REPO_PATH || (existsSync(resolve(process.cwd(), 'self-repo'))
      ? 'self-repo' : fileURLToPath(new URL('../../../', import.meta.url)));
    const trustedRoot = resolve(process.cwd(), selfRepoPath);
    const readTrusted = path => fileSystem.readFileSync(resolve(trustedRoot, path));
    const digestFile = path => `sha256:${createHash('sha256').update(readTrusted(path)).digest('hex')}`;
    const riskPolicy = JSON.parse(readTrusted('.github/workflows/config/review-risk-policy.json'));
    const { catalog, catalogSha256 } = loadReviewModelCatalogFromEnv(env);
    const egressPolicy = JSON.parse(readTrusted('.github/workflows/config/decision-egress-policy.json'));
    const sourceManifestSha256 = hashRoutingSourceManifest({ trustedRoot,
      readFile: (path, root) => fileSystem.readFileSync(resolve(root, path)),
      listTrackedPaths: root => listTrackedPaths
        ? listTrackedPaths(root)
        : execGit('/usr/bin/git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean) });
    const inputsFromDisk = {
      policySha256: digestFile('.github/workflows/config/decision-egress-policy.json'),
      catalogSha256, sourceManifestSha256,
      registry: {}, operationalDossiers: {},
      index: JSON.parse(readTrusted('.github/workflows/config/review-certification-index.json')),
      catalog, riskPolicy, egressPolicy,
      readEvidence: path => {
        const configRoot = resolve(trustedRoot, '.github/workflows/config');
        const root = resolve(configRoot, 'routing-evidence');
        const file = resolve(configRoot, path);
        const rel = relative(root, file);
        if (!path || isAbsolute(path) || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('REVIEW_CERTIFICATION_INVALID');
        const stat = fileSystem.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('REVIEW_CERTIFICATION_INVALID');
        const realRoot = fs.realpathSync(root);
        const realFile = fs.realpathSync(file);
        const realRel = relative(realRoot, realFile);
        if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) throw new Error('REVIEW_CERTIFICATION_INVALID');
        return fileSystem.readFileSync(file);
      },
      readCliIdentity: () => readInstalledCliIdentity({ env: process.env, targetRoot: env.TARGET_REPO_PATH || 'target-repo' }),
    };
    inputs = { ...inputsFromDisk, ...trustedInputs };
    const initialAuthority = await (inputs.fetchCurrentAuthorization ?? fetchCurrentAuthorization)(authorityParams);
    if (!initialAuthority?.registry) activationDenied('AUTHORITY_INITIAL_LOAD');
    inputs.registry = initialAuthority.registry;
    inputs.operationalDossiers = initialAuthority.operationalDossiers;
  }
  const riskPolicy = inputs.riskPolicy;
  const policy = inputs.egressPolicy;
  const catalog = inputs.catalog;
  const checkedAt = now();
  const startup = offModeRoutingEnabled ? { authorized: true, reason: 'GLOBAL_FLAG', approvalRefs: [] }
    : evaluateRoutingStartup({ mode: binding.mode,
      repoIdentity: { repo_id: repoIdentity.id, full_name: repoIdentity.full_name }, registry: inputs.registry,
      operationalDossiers: inputs.operationalDossiers, policySha256: inputs.policySha256,
      catalogSha256: inputs.catalogSha256, sourceManifestSha256: inputs.sourceManifestSha256, now: checkedAt });
  if (!startup.authorized) activationDenied();
  writeCatalogSnapshot({ runTemp: env.RUNNER_TEMP, catalog, catalogSha256: inputs.catalogSha256, fileSystem });
  const checkoutIdentity = await readCheckoutIdentity({ cwd: env.TARGET_REPO_PATH || 'target-repo', expectedRepo: env.TARGET_REPO, expectedHeadSha: binding.headSha, ...(runGit ? { runGit } : {}) });
  const preview = JSON.parse(fileSystem.readFileSync(env.OCR_PREVIEW_PATH, 'utf8'));
  const features = classifyPRRisk(await extractPRFeatures({ cwd: env.TARGET_REPO_PATH || 'target-repo', baseRef: env.BASE_REF, headSha: binding.headSha, preview, ...(runGit ? { runGit } : {}) }),
    riskPolicy, { repository: repoIdentity.full_name });
  if (glmCanary) assertGlmCanaryScope(features);
  const deterministicDecisionSkip = features.reviewable_file_count > 0 && decisionLlmEnabled
    && !features.features_incomplete
    && features.risk_floor === (features.strategy_ceiling ?? features.risk_floor);
  const grant = decisionLlmEnabled && !deterministicDecisionSkip
    ? await authorizeDecisionEgress({ targetRepo: env.TARGET_REPO, headSha: binding.headSha, checkoutIdentity,
      runBinding: binding, installationToken: env.GITHUB_TOKEN, policy, fetchImpl,
      decisionLlmEnabled, routingMode: binding.mode })
    : { allowed: false, approval_ref: null };
  let egressStatus = 'not_checked';
  if (grant.allowed) egressStatus = 'allowed';
  else if (decisionLlmEnabled && !deterministicDecisionSkip) egressStatus = 'denied';
  let decision = { status: decisionLlmEnabled ? 'not_requested' : 'disabled', latencyMs: null, cost: null };
  let verifiedBundle = null;
  let cliIdentity = null;
  const needsModel = (binding.mode === 'enforce' || offModeRoutingEnabled) && features.reviewable_file_count > 0;
  // Shadow resolves no model, but it is where a catalog is observed before activation.
  if (features.reviewable_file_count > 0) reportCatalogAlignment(catalog);
  if (binding.mode === 'enforce' && features.reviewable_file_count > 0) {
    const loadedCli = await (readCliIdentity ?? inputs.readCliIdentity)();
    cliIdentity = loadedCli;
    const verified = loadVerifiedCertification({ catalog, index: inputs.index, registry: inputs.registry,
      repoIdentity: { repo_id: repoIdentity.id, full_name: repoIdentity.full_name }, now: checkedAt,
      readEvidence: readEvidence ?? inputs.readEvidence, cliBinarySha256: loadedCli.binarySha256 });
    if (verified.verifiedCertificationRefs.length === 0 || verified.cliAvailableModels.length === 0) {
      throw new Error('REVIEW_CERTIFICATION_INVALID');
    }
    verifiedBundle = { catalog, evidence: { verifiedCertificationRefs: verified.verifiedCertificationRefs,
      cliAvailableModels: verified.cliAvailableModels } };
  }
  let freshStartup = startup;
  let latestAuthorization = { registry: inputs.registry, operationalDossiers: inputs.operationalDossiers };
  if (features.reviewable_file_count > 0 && !features.features_incomplete
      && (grant.allowed || offModeRoutingEnabled || ['shadow', 'enforce'].includes(binding.mode))) {
    latestAuthorization = await (inputs.fetchCurrentAuthorization ?? fetchCurrentAuthorization)({ ...authorityParams, now: now() });
    if (!latestAuthorization?.registry) activationDenied('AUTHORITY_REFRESH_LOAD');
    freshStartup = offModeRoutingEnabled ? { authorized: true, reason: 'GLOBAL_FLAG', approvalRefs: [] }
      : evaluateRoutingStartup({ mode: binding.mode,
        repoIdentity: { repo_id: repoIdentity.id, full_name: repoIdentity.full_name }, registry: latestAuthorization.registry,
        operationalDossiers: latestAuthorization.operationalDossiers, policySha256: inputs.policySha256,
        catalogSha256: inputs.catalogSha256, sourceManifestSha256: inputs.sourceManifestSha256, now: now() });
    if (!freshStartup.authorized) activationDenied();
  }
  if (offModeRoutingEnabled && needsModel) {
    cliIdentity = await (readCliIdentity ?? inputs.readCliIdentity)();
    // A stale certification must not disable advisory classification in off mode.
    // Still fail closed if the pinned CLI binary or catalog model allowlist differs.
    const inventory = loadPinnedCliInventory({ index: inputs.index,
      readEvidence: readEvidence ?? inputs.readEvidence, cliBinarySha256: cliIdentity.binarySha256 });
    verifiedBundle = { catalog, evidence: { cliAvailableModels: inventory.cliAvailableModels,
      inventorySha256: inventory.inventorySha256, cliBinarySha256: inventory.cliBinarySha256,
      index: inputs.index,
      revokedRefs: latestAuthorization.registry.revoked_refs,
      readEvidence: readEvidence ?? inputs.readEvidence } };
  }
  if (features.reviewable_file_count > 0 && decisionLlmEnabled && !features.features_incomplete) {
    // The decision only proposes strategy. The local resolver sets the ceiling
    // to the risk floor, so its recommendation cannot change model, fallback,
    // scope, or any other execution decision.
    const deterministicStrategyCeiling = features.strategy_ceiling ?? features.risk_floor;
    if (features.risk_floor === deterministicStrategyCeiling) {
      decision = { status: 'deterministic_skip', latencyMs: null, cost: null };
    } else if (grant.allowed) {
      decision = await requestReviewDecision({ decisionState: buildDecisionState(features), grant, expectedBinding: binding, apiKey: env.OPENROUTER_API_KEY, apiUrl: env.DECISION_LLM_API_URL, modelId: env.DECISION_LLM_MODEL_ID, fetchImpl, timeoutMs: 5000 });
      console.info(formatDecisionDiagnostic(decision));
    }
  }
  if (!decisionLlmEnabled && features.reviewable_file_count > 0) decision = { status: 'disabled', latencyMs: null, cost: null };
  const resolved = selectReviewRoute({ mode: binding.mode, decisionLlmEnabled, reviewModelRoutingEnabled, features, decision,
    certifiedCatalog: needsModel ? verifiedBundle : catalog,
    runBinding: binding });
  const normalizedDecisionStatus = resolved.decisionStatus === 'egress_denied' ? 'unavailable' : resolved.decisionStatus;
  const auditRoute = { ...resolved, decisionStatus: normalizedDecisionStatus };
  const record = createRoutingDecisionRecord({ runBinding: binding, features, decision, egressStatus, route: auditRoute, policyVersions: { policyVersion: policy.policy_version, modelCatalogVersion: catalog.catalog_version } });
  const policyVersions = { policyVersion: policy.policy_version, modelCatalogVersion: catalog.catalog_version };
  let terminalModelId = null;
  if (globalOptIn) {
    terminalModelId = typeof env.OCR_LLM_MODEL === 'string' && env.OCR_LLM_MODEL.trim()
      ? normalizeAntigravityModel(env.OCR_LLM_MODEL)
      : env.OCR_LLM_MODEL;
  }
  let routeStatus;
  if (features.reviewable_file_count === 0) {
    routeStatus = 'no_reviewable_files';
  } else if (['succeeded', 'disabled', 'deterministic_skip'].includes(normalizedDecisionStatus)) {
    routeStatus = 'prepared';
  } else {
    routeStatus = 'degraded';
  }
  const routeResult = {
    ...resolved,
    status: routeStatus,
    decisionStatus: normalizedDecisionStatus,
    reviewableCount: features.reviewable_file_count,
    selectedModelId: resolved.selectedReviewModel,
    terminalModelId,
  };
  const serializedRoute = serializeSelectedReviewRoute({ route: routeResult, runBinding: binding, policyVersions });
  {
    writeRoutingExecutionContext({ runTemp: env.RUNNER_TEMP, fileSystem, context: {
      schema_version: '1', binding: { workflowRunId: binding.workflowRunId, runAttempt: binding.runAttempt,
         headSha: binding.headSha, mode: binding.mode, decisionLlmEnabled, reviewModelRoutingEnabled },
      repo_identity: { repoId: repoIdentity.id, fullName: repoIdentity.full_name, headSha: binding.headSha },
      authorization: { policy_sha256: inputs.policySha256.slice(7), catalog_sha256: inputs.catalogSha256.slice(7),
        source_manifest_sha256: inputs.sourceManifestSha256.slice(7), approval_refs: freshStartup.approvalRefs },
      certification_refs: binding.mode === 'enforce' ? verifiedBundle?.evidence.verifiedCertificationRefs.map(ref => ref.certification_reference) ?? [] : [],
      cli_inventory_sha256: needsModel ? inputs.index.cli_inventory.sha256 : null,
      cli_binary_sha256: needsModel ? cliIdentity.binarySha256 : null,
    } });
    const expectedBinding = { workflowRunId: binding.workflowRunId, runAttempt: binding.runAttempt, headSha: binding.headSha,
       mode: binding.mode, decisionLlmEnabled, reviewModelRoutingEnabled };
    const sealedContext = readRoutingExecutionContext({ runTemp: env.RUNNER_TEMP, expectedBinding, fileSystem });
    revalidateRoutingExecutionContext({ context: sealedContext, expectedBinding,
      trustedInputs: { ...inputs, registry: latestAuthorization.registry, operationalDossiers: latestAuthorization.operationalDossiers,
         catalog, needsModel, ...(offModeRoutingEnabled ? { certificationRepoIdentity: { repo_id: centralIdentity.id, full_name: centralIdentity.full_name } } : {}),
        readEvidence: readEvidence ?? inputs.readEvidence },
      repoIdentity: { repo_id: repoIdentity.id, full_name: repoIdentity.full_name }, now: now(),
      cliBinarySha256: needsModel ? cliIdentity.binarySha256 : null });
  }
  writeRoutingDecision({ runTemp: env.RUNNER_TEMP, record });
  // Uploaded with the routing audit. It adds what decision.json cannot express:
  // ceiling, raw recommendation, primary and fallback candidates.
  const recommended = serializedRoute.decision_status === 'succeeded';
  const explanationPath = join(env.RUNNER_TEMP, 'ocr-routing', 'route-explanation.json');
  fileSystem.writeFileSync(explanationPath, `${JSON.stringify({
    ...serializedRoute,
    classification_status: features.classification_status,
    decision_probabilities: recommended ? { fast: decision.probabilities.fast, deep: decision.probabilities.deep } : null,
    decision_confidence: recommended ? decision.confidence ?? null : null,
  })}\n`, { mode: 0o600, flag: 'wx' });
  fileSystem.chmodSync(explanationPath, 0o600);
  writeSelectedReviewRoute({ runTemp: env.RUNNER_TEMP, result: { route: routeResult, runBinding: binding, policyVersions }, fs: fileSystem });
  fileSystem.writeFileSync(join(env.RUNNER_TEMP, 'ocr-routing-state.json'), `${JSON.stringify({ review_scope_gap: features.review_scope_gap, features_incomplete: features.features_incomplete, owner_approval_ref: grant.approval_ref })}\n`, { mode: 0o600, flag: 'wx' });
  fileSystem.chmodSync(join(env.RUNNER_TEMP, 'ocr-routing-state.json'), 0o600);
  return { route: serializedRoute, decisionRecord: record, egressStatus };
}
