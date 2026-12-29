const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const BATCH_PATTERN = /^batch-\d{3}-[0-9a-f]{16}$/i;

function sameRepo(left, right) {
  return isValidRepoIdentity(left) && isValidRepoIdentity(right) &&
    left.repo_id === right.repo_id &&
    left.full_name === right.full_name;
}

function isValidRepoIdentity(value) {
  return Number.isSafeInteger(value?.repo_id) && value.repo_id > 0 &&
    typeof value?.full_name === 'string' &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.full_name);
}

function sameSnapshots(left, right) {
  return left?.baseTipSha === right?.baseTipSha &&
    left?.mergeBaseSha === right?.mergeBaseSha &&
    left?.headSha === right?.headSha;
}

function normalizedSha256(value) {
  return typeof value === 'string' ? value.replace(/^sha256:/, '') : '';
}

/** Internal route-bound authorization for a prompt already validated by the batch runner. */
export async function authorizePhaseAAttempt(candidate, {
  requestedMode,
  routeMode,
  decisionLlmEnabled,
  reviewModelRoutingEnabled = false,
  expectedBinding,
  repoIdentity,
  snapshots,
  sourceManifestSha256,
  phaseAAttempt,
  route,
  authorizedTerminalModel,
  authorizeBeforeSpawn,
} = {}) {
  const offModeRouting = routeMode === 'off'
    && (decisionLlmEnabled === true || reviewModelRoutingEnabled === true)
    && expectedBinding?.decisionLlmEnabled === decisionLlmEnabled
    && (expectedBinding?.reviewModelRoutingEnabled ?? false) === reviewModelRoutingEnabled;
  const allowedRoute = routeMode === 'enforce' || offModeRouting;
  const allowedModels = [route?.selected_model_id, ...(route?.fallback_models ?? [])];
  // The terminal candidate comes only from runRoutingReview after its existing
  // terminal approval/probe path. A terminal field in the route alone is insufficient.
  if (decisionLlmEnabled && routeMode === 'off' && typeof authorizedTerminalModel === 'string' &&
      authorizedTerminalModel === route?.terminal_model_id) {
    allowedModels.push(authorizedTerminalModel);
  }
  if (
    requestedMode !== 'enabled' ||
    !allowedRoute ||
    expectedBinding?.mode !== routeMode ||
    !candidate ||
    !phaseAAttempt ||
    typeof authorizeBeforeSpawn !== 'function' ||
    !sameRepo(candidate.repoIdentity, repoIdentity) ||
    !sameRepo(phaseAAttempt.repoIdentity, repoIdentity) ||
    !sameSnapshots(candidate.snapshots, snapshots) ||
    !sameSnapshots(phaseAAttempt.snapshots, snapshots) ||
    candidate.snapshots?.headSha !== expectedBinding.headSha ||
    candidate.mode !== routeMode ||
    candidate.destination !== 'antigravity' ||
    phaseAAttempt.destination !== candidate.destination ||
    candidate.sourceManifestSha256 !== normalizedSha256(sourceManifestSha256) ||
    phaseAAttempt.sourceManifestSha256 !== normalizedSha256(sourceManifestSha256) ||
    !SHA_PATTERN.test(candidate.snapshots?.baseTipSha ?? '') ||
    !SHA_PATTERN.test(candidate.snapshots?.mergeBaseSha ?? '') ||
    !SHA_PATTERN.test(candidate.snapshots?.headSha ?? '') ||
    !SHA256_PATTERN.test(normalizedSha256(sourceManifestSha256)) ||
    typeof candidate.modelId !== 'string' ||
    !allowedModels.includes(candidate.modelId) ||
    candidate.batchId !== phaseAAttempt.batchId ||
    !BATCH_PATTERN.test(candidate.batchId ?? '') ||
    typeof candidate.prompt !== 'string' ||
    candidate.prompt.length === 0 ||
    !Number.isSafeInteger(candidate.promptBytes) ||
    candidate.promptBytes <= 0 ||
    candidate.promptBytes > 60_000 ||
    !SHA256_PATTERN.test(candidate.promptSha256 ?? '') ||
    candidate.prompt !== phaseAAttempt.prompt ||
    candidate.promptBytes !== phaseAAttempt.promptBytes ||
    candidate.promptSha256 !== phaseAAttempt.promptSha256
  ) return false;

  try {
    return await authorizeBeforeSpawn(candidate.modelId) === true;
  } catch {
    return false;
  }
}
