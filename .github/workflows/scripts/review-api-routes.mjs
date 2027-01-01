import { createHash } from 'node:crypto';

// The only definition of the AI Gateway BYOK review routes. It lives under
// scripts/ so the routing source manifest already binds it to every routed run.
// A route here is not an approval: the catalog entry stays pending until an
// Owner issues a runtime certification bound to reviewApiRuntimeSha256().
const ROUTES = Object.freeze({
  'google-ai-studio/gemini-4-hydrogen': Object.freeze({
    runtime: 'google-generate-content',
    auth_route: 'cloudflare-ai-gateway-byok',
    gateway_provider: 'google-ai-studio',
    provider_path: 'v1beta/models/gemini-4-hydrogen:generateContent',
    upstream_model: 'gemini-4-hydrogen',
    quota_pool: 'google_ai_studio_free',
    thinking_level: 'LOW',
    max_output_tokens: 16_384,
    max_requests: 1,
    requires_repository_approval: true,
  }),
  'ollama-cloud/glm-5.3-flash': Object.freeze({
    runtime: 'opencodereview-native',
    auth_route: 'cloudflare-ai-gateway-byok',
    gateway_provider: 'custom-ollama-cloud',
    // The Custom Provider base URL already ends in /v1/.
    provider_path: 'chat/completions',
    upstream_model: 'glm-5.3-flash',
    quota_pool: 'ollama_cloud_pro',
    max_output_tokens: 16_384,
    max_requests: 12,
    requires_repository_approval: false,
    ocr_version: 'v1.15.2',
    ocr_binary_sha256: '298a7fde6d3f9b9fe16f0fd29e280f2cfb1e1386a9fae2956a7ae3020dce4e2a',
    ocr_effort: 'low',
  }),
});

// Repositories whose review content may be sent to the Google free tier. Being
// public is not a reason to add one. Entry: { id, full_name, approval_ref }.
const GOOGLE_FREE_TIER_REPOSITORIES = Object.freeze([]);

export function reviewApiRoute(modelId) {
  return typeof modelId === 'string' && Object.hasOwn(ROUTES, modelId) ? ROUTES[modelId] : null;
}

export function isReviewApiModel(modelId) {
  return reviewApiRoute(modelId) !== null;
}

// API routes are never listed by the agy CLI inventory; every other model
// still has to be.
export function isReviewRuntimeAvailable(modelId, cliAvailableModels) {
  return isReviewApiModel(modelId)
    || (Array.isArray(cliAvailableModels) && cliAvailableModels.includes(modelId));
}

// Any change to provider, model, limits or OCR binary changes this digest and
// therefore invalidates an existing runtime certification.
export function reviewApiRuntimeSha256(modelId) {
  const route = reviewApiRoute(modelId);
  if (!route) return null;
  const identity = Object.keys(route).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(key => [key, route[key]]);
  return createHash('sha256').update(JSON.stringify([modelId, identity])).digest('hex');
}

export function isReviewEgressApproved(route, repoIdentity, approvals = GOOGLE_FREE_TIER_REPOSITORIES) {
  if (route?.requires_repository_approval !== true) return route?.requires_repository_approval === false;
  return Number.isSafeInteger(repoIdentity?.repo_id) && repoIdentity.repo_id > 0
    && approvals.some(entry => entry?.id === repoIdentity.repo_id
      && entry.full_name === repoIdentity.full_name
      && typeof entry.approval_ref === 'string' && /^OWNER-[A-Z0-9][A-Z0-9-]{0,63}$/.test(entry.approval_ref));
}
