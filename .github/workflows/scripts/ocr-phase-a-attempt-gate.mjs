const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const BATCH_PATTERN = /^batch-\d{3}-[0-9a-f]{16}$/i;

function sameRepo(left, right) {
  return left?.repo_id === right?.repo_id && left?.full_name === right?.full_name;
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
  expectedBinding,
  repoIdentity,
  snapshots,
  sourceManifestSha256,
  phaseAAttempt,
  route,
  authorizeBeforeSpawn,
} = {}) {
  if (
    requestedMode !== 'enabled' ||
    routeMode !== 'enforce' ||
    expectedBinding?.mode !== 'enforce' ||
    !candidate ||
    !phaseAAttempt ||
    typeof authorizeBeforeSpawn !== 'function' ||
    !sameRepo(candidate.repoIdentity, repoIdentity) ||
    !sameRepo(phaseAAttempt.repoIdentity, repoIdentity) ||
    !sameSnapshots(candidate.snapshots, snapshots) ||
    !sameSnapshots(phaseAAttempt.snapshots, snapshots) ||
    candidate.snapshots?.headSha !== expectedBinding.headSha ||
    candidate.mode !== 'enforce' ||
    candidate.destination !== 'antigravity' ||
    phaseAAttempt.destination !== candidate.destination ||
    candidate.sourceManifestSha256 !== normalizedSha256(sourceManifestSha256) ||
    phaseAAttempt.sourceManifestSha256 !== normalizedSha256(sourceManifestSha256) ||
    !SHA_PATTERN.test(candidate.snapshots?.baseTipSha ?? '') ||
    !SHA_PATTERN.test(candidate.snapshots?.mergeBaseSha ?? '') ||
    !SHA_PATTERN.test(candidate.snapshots?.headSha ?? '') ||
    !SHA256_PATTERN.test(normalizedSha256(sourceManifestSha256)) ||
    typeof candidate.modelId !== 'string' ||
    ![route?.selected_model_id, ...(route?.fallback_models ?? [])].includes(candidate.modelId) ||
    candidate.batchId !== phaseAAttempt.batchId ||
    !BATCH_PATTERN.test(candidate.batchId ?? '') ||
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
