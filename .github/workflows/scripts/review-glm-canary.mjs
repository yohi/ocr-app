import { reviewApiRuntimeSha256 } from './review-api-routes.mjs';

export const GLM_CANARY_MODEL = 'ollama-cloud/glm-5.3-flash';
export const GLM_CANARY_EVENT = 'open_code_review_glm_canary';
const CENTRAL_REPO = 'yohi/ocr-app';
const PROTECTED_REF = 'refs/heads/master';
const AUTH_KEYS = [
  'repository', 'repo_id', 'pr_number', 'head_sha', 'base_sha', 'run_number', 'model_id',
  'runtime_sha256', 'gateway_identity_sha256', 'review_rules_sha256', 'expires_at',
  'approval_ref', 'data_transfer_approved', 'max_requests',
];
const PAYLOAD_KEYS = ['target_repo', 'head_repo', 'pr_number', 'commit_sha', 'base_ref'];
const REPOSITORY = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9_./-]*$/;
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const APPROVAL = /^OWNER-[A-Z0-9][A-Z0-9-]{0,63}$/;
const matches = (value, pattern) => typeof value === 'string' && !/[\r\n]/.test(value) && pattern.test(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const exactKeys = (value, keys) => value && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function deny() {
  throw new Error('GLM_CANARY_DENIED');
}

export function readGlmCanaryGrant({ env, event, rawGrant, ruleSha256, now = Date.now() }) {
  if (event?.action !== GLM_CANARY_EVENT) return null;
  // The Repository Variable specifies scope. Only the authenticated repository
  // owner can request it, and only GitHub's first attempt of that workflow run
  // number can use it. A different workflow or dispatch cannot replay it.
  const sender = event.sender;
  if (env.GITHUB_EVENT_NAME !== 'repository_dispatch' || env.GITHUB_REPOSITORY !== CENTRAL_REPO ||
      env.GITHUB_REF !== PROTECTED_REF || env.GITHUB_REF_PROTECTED !== 'true' ||
      env.GITHUB_WORKFLOW_REF !== `${CENTRAL_REPO}/.github/workflows/ocr-engine.yml@${PROTECTED_REF}` ||
      env.GITHUB_RUN_ATTEMPT !== '1' || sender?.type !== 'User' || !positiveInteger(sender.id) ||
      String(sender.id) !== env.GITHUB_REPOSITORY_OWNER_ID || String(sender.id) !== env.GITHUB_ACTOR_ID ||
      env.DECISION_ROUTING_MODE !== 'off' || env.DECISION_LLM_ENABLED !== 'false' ||
      env.REVIEW_MODEL_ROUTING_ENABLED !== 'true' || env.OCR_CODEGRAPH_PHASE_A_MODE !== 'off') deny();

  let grant;
  try { grant = JSON.parse(rawGrant); } catch { deny(); }
  if (!exactKeys(grant, AUTH_KEYS) || !positiveInteger(grant.repo_id) || !positiveInteger(grant.pr_number) ||
      !positiveInteger(grant.run_number) || String(grant.run_number) !== env.GITHUB_RUN_NUMBER ||
      !matches(grant.repository, REPOSITORY) || !matches(grant.head_sha, SHA) || !matches(grant.base_sha, SHA) ||
      grant.model_id !== GLM_CANARY_MODEL || grant.runtime_sha256 !== reviewApiRuntimeSha256(GLM_CANARY_MODEL) ||
      !matches(grant.gateway_identity_sha256, HASH) || !matches(grant.review_rules_sha256, HASH) ||
      !matches(ruleSha256, HASH) || grant.review_rules_sha256 !== ruleSha256 ||
      !matches(grant.approval_ref, APPROVAL) ||
      grant.data_transfer_approved !== true || grant.max_requests !== 12) deny();

  if (!matches(grant.expires_at, DATE)) deny();
  const expiry = Date.parse(grant.expires_at);
  if (!Number.isFinite(expiry) || !Number.isFinite(now) ||
      now >= expiry || new Date(expiry).toISOString() !== grant.expires_at || expiry - now > 7 * 86_400_000) deny();

  const target = event.client_payload;
  if (!exactKeys(target, PAYLOAD_KEYS) || target.target_repo !== grant.repository ||
      target.head_repo !== grant.repository || target.pr_number !== grant.pr_number ||
      target.commit_sha !== grant.head_sha || !matches(target.base_ref, BRANCH)) deny();
  return Object.freeze(grant);
}

export function assertGlmCanaryTarget({ grant, pull, baseRef, ownerId, openThreads }) {
  if (pull?.state !== 'open' || pull.number !== grant.pr_number ||
      pull.head?.repo?.id !== grant.repo_id || pull.head.repo.full_name !== grant.repository ||
      pull.base?.repo?.id !== grant.repo_id || pull.base.repo.full_name !== grant.repository ||
      !positiveInteger(pull.base.repo.owner?.id) || String(pull.base.repo.owner.id) !== ownerId ||
      pull.head.sha !== grant.head_sha || pull.base.sha !== grant.base_sha || pull.base.ref !== baseRef ||
      !Array.isArray(openThreads) || openThreads.length !== 0) deny();
}

export function assertGlmCanaryScope(features) {
  if (features.risk_floor !== 'fast' || features.classification_status !== 'allowlisted_docs_only' ||
      features.change_size !== 'small' || features.features_incomplete !== false ||
      features.review_scope_gap !== false || features.security_signal !== 'metadata_not_observed' ||
      features.migration_signal !== 'metadata_not_observed' || features.all_changed_file_count !== 1 ||
      features.reviewable_file_count !== 1 || features.excluded_file_count !== 0 ||
      features.change_areas?.length !== 1 || features.change_areas[0] !== 'docs') deny();
}

export function assertGlmCanaryPlan({ grant, context, batches }) {
  const { records, snapshots, verifiedSelection } = context.internalContext;
  const batch = batches[0];
  const path = verifiedSelection?.reviewableFiles?.[0]?.path;
  if (snapshots?.headSha !== grant.head_sha || snapshots.baseTipSha !== grant.base_sha ||
      typeof path !== 'string' || verifiedSelection.reviewableFiles.length !== 1 ||
      verifiedSelection.excludedFiles?.length !== 0 || batches.length !== 1 ||
      batch?.files?.length !== 1 || batch.files[0] !== path ||
      !Array.isArray(batch.recordIds) || !records?.length) deny();
  const owned = new Set(batch.recordIds);
  if (batch.recordIds.length !== owned.size || owned.size !== records.length ||
      !records.every(record => record.path === path && owned.has(record.id))) deny();
}

export function glmCanaryCatalog(catalog) {
  const matches = catalog.models.filter(model => model.model_id === GLM_CANARY_MODEL);
  const [entry] = matches;
  if (matches.length !== 1 || entry.certification_status !== 'certified' ||
      entry.capability_tier !== 'fast' || entry.allowed_fallbacks?.length !== 0) deny();
  return { ...catalog, strategies: { ...catalog.strategies, fast: { preferred_model_id: GLM_CANARY_MODEL } } };
}
