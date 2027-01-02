import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runHost, runThreadHost } from './antigravity-host.mjs';
import { createProxyServer } from './llm-proxy.mjs';
import { isRateLimitExhausted } from './ocr-rate-limit-signal.mjs';
import { validateQuotaHistory, validateRoutingAttempts } from './routing-attempts.mjs';
import { runRoutingReview } from './run-routing-review.mjs';
import { createReviewApiHost, resolvePinnedOcrBinary, reviewGatewayIdentitySha256, takeReviewGatewayConfig } from './review-api-host.mjs';
import { isReviewEgressApproved, reviewApiRoute, reviewApiRuntimeSha256 } from './review-api-routes.mjs';
import { createParallelQuotaPoolState, createQuotaPoolState } from './review-quota-pools.mjs';
import { resolvePinnedModels, validateCatalogSemantics } from './validate-review-model-catalog.mjs';

const GOOGLE = 'google-ai-studio/gemini-4-hydrogen';
const OLLAMA = 'ollama-cloud/glm-5.3-flash';
const ACCOUNT = 'a'.repeat(32);
const TOKEN = 'synthetic-run-token-0123456789';
const PROMPT = 'synthetic prompt canary';
const repoIdentity = { repo_id: 7, full_name: 'owner/repo' };
const egressApprovals = [{ id: 7, full_name: 'owner/repo', approval_ref: 'OWNER-TEST-1' }];
const NOW = Date.parse('2027-01-15T00:00:00.000Z');
const readConfig = name => readFileSync(new URL(`../config/${name}`, import.meta.url));
const quotaConfig = JSON.parse(readConfig('review-model-quota-pools.json'));
const rulePath = fileURLToPath(new URL('../config/markdown-review-rules.json', import.meta.url));
const gatewayEnv = () => ({ OCR_REVIEW_GATEWAY_ACCOUNT_ID: ACCOUNT, OCR_REVIEW_GATEWAY_ID: 'synthetic-gateway',
  OCR_REVIEW_GATEWAY_RUN_TOKEN: TOKEN });
const review = (extra = {}) => ({ schema_version: '1.0', mode: 'review', status: 'success', coverage: 1,
  findings: [], message: '', ...extra });
const googleBody = (payload = review(), extra = {}) => ({
  candidates: [{ finishReason: 'STOP', content: { parts: [
    { thought: true, text: 'hidden' }, { text: typeof payload === 'string' ? payload : JSON.stringify(payload) }] } }],
  modelVersion: 'gemini-4-hydrogen', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 3 }, ...extra });
const json = (value, status = 200) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status });

function catalogFor(primary, fallbacks = []) {
  return { models: [
    { model_id: primary, certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: fallbacks },
    ...fallbacks.map(id => ({ model_id: id, certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: [] })),
  ] };
}

async function runModel({ model = GOOGLE, fallbacks = [], fetchImpl, env = gatewayEnv(), approvals = egressApprovals,
  quota = createQuotaPoolState({ config: quotaConfig }), hostOptions = {}, apiOptions = {}, batch = {}, agySpawn } = {}) {
  const logs = [];
  const events = [];
  const requests = [];
  const identity = { resolvedPath: '/attested/agy', binarySha256: 'a'.repeat(64) };
  const api = createReviewApiHost({ gateway: takeReviewGatewayConfig(env), repoIdentity, quotaPoolState: quota,
    trustedInputs: trustedFor(model), now: () => NOW, egressApprovals: approvals, maxPromptBytes: 60_000, log: line => logs.push(line),
    fetchImpl: async (url, init) => { requests.push({ url, ...init, body: JSON.parse(init.body) }); return fetchImpl(url, init); },
    ...apiOptions });
  const invokeReviewApi = api.forBatch(batch);
  const result = await runHost({
    prompt: PROMPT, cwd: '/tmp', model, fallbackModels: fallbacks, modelCatalog: catalogFor(model, fallbacks),
    routingMode: 'off', reviewModelRoutingEnabled: true, quotaPoolState: quota, timeoutMs: 5_000, maxRetries: 2, retryDelayMs: 0,
    executablePath: identity.resolvedPath, executableIdentity: identity, targetRoot: '/tmp', readCliIdentity: () => identity,
    authorizeBeforeSpawn: async () => true, onAttemptEvent: event => events.push(event), onDiagnostic: line => logs.push(line),
    spawn: agySpawn ?? (() => { throw new Error('agy must not start'); }), invokeReviewApi, ...hostOptions,
  });
  const exposed = JSON.stringify([result, logs, events]);
  for (const secret of [TOKEN, ACCOUNT, PROMPT, 'provider-body-canary']) assert.equal(exposed.includes(secret), false, secret);
  return { result, logs, events, requests, quota, invokeReviewApi,
    completed: events.filter(item => item.event === 'attempt_completed') };
}

test('gateway config requires every valid setting and always removes the token from the environment', () => {
  for (const change of [{ OCR_REVIEW_GATEWAY_ACCOUNT_ID: '' }, { OCR_REVIEW_GATEWAY_ID: '../x' },
    { OCR_REVIEW_GATEWAY_RUN_TOKEN: '' }, { OCR_REVIEW_GATEWAY_RUN_TOKEN: `${TOKEN}\nx` }]) {
    const env = { ...gatewayEnv(), ...change };
    assert.equal(takeReviewGatewayConfig(env), null);
    assert.equal('OCR_REVIEW_GATEWAY_RUN_TOKEN' in env, false);
  }
  const env = gatewayEnv();
  const config = takeReviewGatewayConfig(env);
  assert.equal('OCR_REVIEW_GATEWAY_RUN_TOKEN' in env, false);
  assert.equal(JSON.stringify(config).includes(TOKEN), false);
  assert.equal(config.endpoint(reviewApiRoute(OLLAMA)),
    `https://gateway.ai.cloudflare.com/v1/${ACCOUNT}/synthetic-gateway/custom-ollama-cloud/chat/completions`);
});

test('Google route sends one native request with BYOK headers, schema and thinking level', async () => {
  const finding = { severity: 'high', path: 'src/a.js', line: 2, message: 'bug' };
  const { result, requests, completed, logs } = await runModel({ fetchImpl: () => json(googleBody(review({ findings: [finding] }))) });
  assert.equal(result.status, 'success');
  assert.deepEqual(result.findings, [finding]);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url,
    `https://gateway.ai.cloudflare.com/v1/${ACCOUNT}/synthetic-gateway/google-ai-studio/v1beta/models/gemini-4-hydrogen:generateContent`);
  assert.deepEqual(request.headers, { 'content-type': 'application/json', 'cf-aig-authorization': `Bearer ${TOKEN}`,
    'cf-aig-no-wholesale': 'true', 'cf-aig-skip-cache': 'true', 'cf-aig-collect-log': 'false', 'cf-aig-collect-log-payload': 'false' });
  assert.equal(request.redirect, 'error');
  assert.equal(request.body.contents[0].parts[0].text, PROMPT);
  const config = request.body.generationConfig;
  assert.equal(config.thinkingConfig.thinkingLevel, 'LOW');
  assert.equal(config.responseMimeType, 'application/json');
  assert.ok(config.responseSchema.required.includes('findings'));
  assert.ok(config.maxOutputTokens > 0);
  assert.deepEqual(completed.map(item => [item.model, item.result]), [[GOOGLE, 'host_validated_success']]);
  assert.match(logs.join('\n'), /provider=google-ai-studio auth_route=cloudflare-ai-gateway-byok pool=google_ai_studio_free result=ok requests=1 input_tokens=10 output_tokens=7/);
});

test('invalid Google responses fail closed without a repeated request', async () => {
  const cases = {
    empty: () => json(''), notJson: () => json('provider-body-canary'), array: () => json([]),
    innerJson: () => json(googleBody('provider-body-canary')), schema: () => json(googleBody(review({ coverage: 2 }))),
    model: () => json(googleBody(review(), { modelVersion: 'gemini-4-argon' })),
    usage: () => json(googleBody(review(), { usageMetadata: undefined })),
    truncated: () => json({ ...googleBody(), candidates: [{ ...googleBody().candidates[0], finishReason: 'MAX_TOKENS' }] }),
    blocked: () => json({ ...googleBody(), candidates: [] }),
    oversized: () => json('x'.repeat(1024 * 1024 + 1)),
  };
  for (const [name, fetchImpl] of Object.entries(cases)) {
    const { result, requests, completed } = await runModel({ fetchImpl });
    assert.equal(result.status, 'failed', name);
    assert.equal(result.coverage, 0, name);
    assert.equal(requests.length, 1, name);
    assert.deepEqual(completed.map(item => item.result), ['invalid_output'], name);
  }
});

test('HTTP failures keep the existing classification and never double-spend', async () => {
  const expected = { 400: 'invalid_request', 401: 'authentication_failed', 403: 'permission_denied', 404: 'not_found',
    429: 'rate_limited', 500: 'provider_error', 503: 'service_unavailable', 504: 'service_unavailable' };
  for (const [status, category] of Object.entries(expected)) {
    const { result, requests, logs } = await runModel({ fetchImpl: () => json({ error: 'provider-body-canary' }, Number(status)) });
    assert.equal(result.status, 'failed', status);
    assert.equal(requests.length, 1, status);
    assert.match(logs.join('\n'), new RegExp(`AGY_ERROR_DIAGNOSTIC category=${category} .*error_code=${status}`), status);
    assert.equal(isRateLimitExhausted(result), status === '429', status);
  }
  const network = await runModel({ fetchImpl: () => { throw new Error(`connect ${ACCOUNT} ${TOKEN}`); } });
  assert.equal(network.requests.length, 1);
  assert.deepEqual(network.completed.map(item => item.result), ['transport_error']);
});

test('timeout and HEAD stop abort the in-flight request', async () => {
  const hang = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const keepAlive = setInterval(() => {}, 50);
  try {
    const slow = await runModel({ fetchImpl: hang, hostOptions: { timeoutMs: 30 } });
    assert.equal(slow.result.status, 'failed');
    assert.equal(slow.requests.length, 1);
    assert.match(slow.logs.join('\n'), /stage=timeout reason=timeout/);
    const controller = new AbortController();
    setTimeout(() => controller.abort('HEAD_CHANGED'), 20);
    const stopped = await runModel({ fetchImpl: hang, hostOptions: { reviewAbortSignal: controller.signal } });
    assert.equal(stopped.result.message, 'HEAD_CHANGED');
  } finally { clearInterval(keepAlive); }
});

test('a 429 marks only its account pool, skips that pool afterwards and uses the certified fallback', async () => {
  for (const create of [createQuotaPoolState, createParallelQuotaPoolState]) {
    const quota = create({ config: quotaConfig });
    const agySpawn = () => {
      const child = new EventEmitter();
      Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write() {}, end() {}, once() {} }, kill() {} });
      setImmediate(() => { child.emit('spawn'); child.stdout.emit('data', JSON.stringify(review())); child.emit('close', 0, null); });
      return child;
    };
    const options = { quota, agySpawn, fallbacks: ['claude-opus-5-5-high'], fetchImpl: () => json({}, 429) };
    const first = await runModel(options);
    assert.equal(first.result.status, 'success');
    assert.deepEqual(first.completed.map(item => item.model), [GOOGLE, 'claude-opus-5-5-high']);
    const second = await runModel(options);
    assert.equal(second.requests.length, 0);
    assert.ok(second.events.some(item => item.event === 'candidate_skipped' && item.model === GOOGLE));
  }
});

test('API routes are denied before any request unless every precondition holds', async () => {
  const fetchImpl = () => { throw new Error('must not send'); };
  const withoutPool = createQuotaPoolState({ config: { schema_version: '1', pools: [] } });
  const cases = {
    unconfigured: { env: {} }, egressEmpty: { approvals: [] },
    egressOtherRepo: { approvals: [{ ...egressApprovals[0], id: 8 }] },
    egressNoReference: { approvals: [{ id: 7, full_name: 'owner/repo' }] },
    pool: { quota: withoutPool }, hook: { hostOptions: { invokeReviewApi: undefined } },
    unauthorized: { hostOptions: { authorizeBeforeSpawn: async () => false } },
  };
  for (const [name, options] of Object.entries(cases)) {
    const { result, requests } = await runModel({ fallbacks: ['claude-opus-5-5-high'], fetchImpl, ...options });
    assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED', name);
    assert.equal(requests.length, 0, name);
  }
  const pending = catalogFor(GOOGLE);
  pending.models[0].certification_status = 'pending';
  const uncertified = await runModel({ fetchImpl, hostOptions: { modelCatalog: pending } });
  assert.equal(uncertified.result.message, 'INVALID_FALLBACK_MODELS');
  let spawned = 0;
  const legacy = { prompt: PROMPT, cwd: '/tmp', env: { OCR_LLM_MODEL: OLLAMA }, spawn: () => { spawned += 1; }, invokeReviewApi: fetchImpl };
  for (const run of [runHost(legacy), runThreadHost(legacy), runHost({ ...legacy, routingMode: 'shadow' })]) {
    assert.equal((await run).message, 'ROUTING_ACTIVATION_DENIED');
  }
  assert.equal(spawned, 0);
  assert.equal(isReviewEgressApproved(reviewApiRoute(GOOGLE), repoIdentity), false);
});

function certifiedApi(modelId, mutate = () => {}) {
  const index = JSON.parse(readConfig('review-certification-index.json'));
  const inventory = JSON.parse(readConfig(index.cli_inventory.path));
  const catalog = JSON.parse(readConfig('review-model-catalog.json'));
  const model = catalog.models.find(item => item.model_id === modelId);
  const certification = { schema_version: '2', model_id: modelId, capability_tier: model.capability_tier,
    catalog_version: model.catalog_version, issued_at: '2027-01-01T00:00:00.000Z', expires_at: '2027-02-01T00:00:00.000Z',
    capability_evidence_sha256: 'b'.repeat(64), runtime_evidence_sha256: reviewApiRuntimeSha256(modelId),
    gateway_identity_sha256: reviewGatewayIdentitySha256(ACCOUNT, 'synthetic-gateway') };
  mutate(certification);
  const bytes = Buffer.from(JSON.stringify(certification));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  index.certifications.push({ path: 'routing-evidence/api-test.json', sha256, approval_ref: 'OWNER-API-TEST' });
  Object.assign(model, { certification_status: 'certified', certification_reference: `sha256:${sha256}` });
  catalog.strategies[model.capability_tier].preferred_model_id = modelId;
  return { catalog, tier: model.capability_tier, evidence: { cliAvailableModels: inventory.models, index, revokedRefs: [],
    inventorySha256: index.cli_inventory.sha256, cliBinarySha256: inventory.cli_binary_sha256,
    readEvidence: path => path === 'routing-evidence/api-test.json' ? bytes : readConfig(path) } };
}

function trustedFor(modelId, mutate) {
  const { catalog, evidence } = certifiedApi(modelId, mutate);
  return { catalog, index: evidence.index, readEvidence: evidence.readEvidence };
}

test('only a runtime-bound schema 2 certification approves an API model', () => {
  for (const modelId of [GOOGLE, OLLAMA]) {
    const valid = certifiedApi(modelId);
    assert.equal(resolvePinnedModels(valid.catalog, valid.tier, valid.evidence).primaryModelId, modelId);
    const rejects = value => assert.throws(() => resolvePinnedModels(value.catalog, value.tier, value.evidence), /review_model_unavailable/);
    rejects(certifiedApi(modelId, item => { item.runtime_evidence_sha256 = 'c'.repeat(64); }));
    rejects(certifiedApi(modelId, item => { item.schema_version = '1'; }));
    rejects(certifiedApi(modelId, item => {
      item.schema_version = '1'; item.cli_evidence_sha256 = 'c'.repeat(64);
      delete item.runtime_evidence_sha256; delete item.gateway_identity_sha256;
    }));
    rejects(certifiedApi(modelId, item => { delete item.gateway_identity_sha256; }));
    rejects(certifiedApi(modelId, item => { item.gateway_identity_sha256 = 'synthetic-gateway'; }));
    const revoked = certifiedApi(modelId);
    revoked.evidence.revokedRefs = ['OWNER-API-TEST'];
    rejects(revoked);
  }
  // An agy model cannot use the API certification form.
  const agy = certifiedApi('gemini-4-hydrogen-medium', item => { item.runtime_evidence_sha256 = 'c'.repeat(64); });
  assert.throws(() => resolvePinnedModels(agy.catalog, 'fast', agy.evidence), /review_model_unavailable/);
  const shipped = JSON.parse(readConfig('review-model-catalog.json'));
  shipped.strategies.deep.preferred_model_id = GOOGLE;
  assert.throws(() => resolvePinnedModels(shipped, 'deep', certifiedApi(GOOGLE).evidence), /review_model_unavailable/);
  // Pending entries do not break Enforce; a certified API entry is still unverified there.
  const inventory = certifiedApi(GOOGLE).evidence.cliAvailableModels;
  assert.throws(() => validateCatalogSemantics(certifiedApi(GOOGLE).catalog, { verifiedCertificationRefs: [], cliAvailableModels: inventory }),
    /certification_reference_unverified/);
});

test('an API route sends only to the certified Gateway inside the certified period', async () => {
  const gateway = (accountId, gatewayId) => ({ ...gatewayEnv(), OCR_REVIEW_GATEWAY_ACCOUNT_ID: accountId, OCR_REVIEW_GATEWAY_ID: gatewayId });
  const at = time => ({ apiOptions: { now: () => Date.parse(time) } });
  const denied = {
    otherGateway: { env: gateway(ACCOUNT, 'other-gateway') },
    otherAccount: { env: gateway('b'.repeat(32), 'synthetic-gateway') },
    notYetValid: at('2026-12-31T23:59:59.999Z'),
    expired: at('2027-02-01T00:00:00.000Z'),
    brokenClock: { apiOptions: { now: () => NaN } },
    noCertification: { apiOptions: { trustedInputs: undefined } },
    unreadable: { apiOptions: { trustedInputs: { ...trustedFor(GOOGLE), readEvidence: () => { throw new Error(ACCOUNT); } } } },
    tampered: { apiOptions: { trustedInputs: { ...trustedFor(GOOGLE), readEvidence: () => Buffer.from('{}') } } },
  };
  for (const model of [GOOGLE, OLLAMA]) {
    for (const [name, options] of Object.entries(denied)) {
      const { result, requests, logs } = await runModel({ model, fetchImpl: () => json(googleBody()), ...options });
      assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED', name);
      assert.equal(requests.length, 0, name);
      assert.doesNotMatch(logs.join('\n'), /synthetic-gateway|other-gateway/, name);
    }
  }
  for (const time of ['2027-01-01T00:00:00.000Z', '2027-01-31T23:59:59.999Z']) {
    const { result, requests } = await runModel({ fetchImpl: () => json(googleBody()), ...at(time) });
    assert.equal(result.status, 'success', time);
    assert.equal(requests.length, 1, time);
  }
});

test('a success is refused once the certification or the attempt deadline has passed', async () => {
  let clock = NOW;
  const expired = await runModel({ apiOptions: { now: () => clock }, fetchImpl: () => {
    clock = Date.parse('2027-02-01T00:00:00.000Z');
    return json(googleBody());
  } });
  assert.equal(expired.result.status, 'failed');
  assert.equal(expired.requests.length, 1);
  // The request was spent, so the attempt stays in the audit.
  assert.deepEqual(expired.completed.map(item => item.result), ['invalid_output']);
  assert.match(expired.logs.join('\n'), /result=certification_expired requests=1/);

  // A transport that ignores the abort signal and still answers correctly.
  const late = delay => async () => { await new Promise(done => setTimeout(done, delay)); return json(googleBody()); };
  const overdue = await runModel({ fetchImpl: late(150), hostOptions: { timeoutMs: 40 } });
  assert.equal(overdue.result.status, 'failed');
  assert.equal(overdue.requests.length, 1);
  assert.deepEqual(overdue.completed.map(item => item.result), ['timeout']);
  // The timer callback cannot run while the event loop is blocked.
  const blocked = await runModel({ hostOptions: { timeoutMs: 40 }, fetchImpl: () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    return json(googleBody());
  } });
  assert.deepEqual(blocked.completed.map(item => item.result), ['timeout']);
  const inTime = await runModel({ fetchImpl: late(5), hostOptions: { timeoutMs: 2_000 } });
  assert.equal(inTime.result.status, 'success');
});

test('a certified API model passes routing, reauthorization and the attempt audit; a pending one never starts', async t => {
  const run = async ({ catalog, evidence }, revokedRefs = [], { model = GOOGLE, glmCanary, invoke, fixture } = {}) => {
    const headSha = fixture?.context.internalContext.snapshots.headSha ?? 'a'.repeat(40);
    const strategy = model === GOOGLE ? 'deep' : 'fast';
    const quota = createQuotaPoolState({ config: quotaConfig });
    let requests = 0;
    const native = fixture ? {
      glmCanary: nativeCanary(fixture), checkCanaryHead: async () => true,
      context: fixture.context, repoPath: fixture.repoPath, runTemp: fixture.runTemp,
      rulePath, maxPromptBytes: 60_000, resolveBinary: () => fakeOcr(fixture),
    } : {};
    const api = createReviewApiHost({ gateway: takeReviewGatewayConfig(gatewayEnv()), repoIdentity, quotaPoolState: quota, egressApprovals,
      trustedInputs: { catalog, index: evidence.index, readEvidence: evidence.readEvidence }, now: () => NOW, log: () => {},
      fetchImpl: async () => { requests += 1; return json(fixture ? chat() : googleBody()); }, ...native });
    const attempts = [];
    const route = { effective_mode: 'off', decision_llm_enabled: false, selected_strategy: strategy, selected_model_id: model,
      fallback_models: [], terminal_model_id: null, reviewable_file_count: 1, strategy_ceiling: strategy, risk_floor: strategy };
    const bundle = { catalog, evidence: { ...evidence, revokedRefs, cli_available_models: evidence.cliAvailableModels } };
    const identity = { resolvedPath: '/attested/agy', binarySha256: evidence.cliBinarySha256 };
    const result = await runRoutingReview({
      env: { DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'false', REVIEW_MODEL_ROUTING_ENABLED: 'true', TARGET_REPO_PATH: '/tmp' },
      prompt: PROMPT, cwd: '/tmp', runHost: invoke ?? runHost, glmCanary, invokeReviewApi: api.forBatch(fixture?.batch ?? {}),
      quotaPoolState: quota, onDiagnostic: () => {},
      spawn: () => { throw new Error('agy must not start'); }, readRoute: async () => route, readExecutionContext: async () => ({}),
      readDecision: async () => ({ schema_version: '1', effective_mode: 'off', decision_llm_enabled: false, head_sha: headSha,
        workflow_run_id: '123', run_attempt: 1, classification_status: model === GOOGLE ? 'unclassified_code' : 'allowlisted_docs_only',
        risk_floor: strategy, reviewable_file_count: 1,
        proposed_strategy: strategy, selected_strategy: strategy, route_source: 'deterministic_fallback', decision_status: 'disabled',
        egress_status: 'not_checked', observer_status: 'not_started', decision_latency_ms: null, decision_api_cost: null,
        policy_version: 'v1', feature_schema_version: '3', decision_state_version: '1', model_catalog_version: 'v1' }),
      fetchCurrentAuthorization: async () => ({ registry: { revoked_refs: [] }, operationalDossiers: {} }),
      revalidateExecutionContext: async () => ({ certifiedBundle: bundle }), readInstalledCliIdentity: async () => identity,
      trustedInputs: { catalog, index: evidence.index, readEvidence: evidence.readEvidence }, repoIdentity,
      expectedBinding: { workflowRunId: '123', runAttempt: 1, headSha, mode: 'off', decisionLlmEnabled: false, reviewModelRoutingEnabled: true },
      createRecorder: async () => ({ runAttemptId: 'b'.repeat(32), seal() {},
        onAttemptEvent: event => attempts.push({ ...event, batch_index: 1 }) }),
    });
    return { result, requests, attempts, route, bundle };
  };
  const approved = await run(certifiedApi(GOOGLE));
  assert.equal(approved.result.status, 'success');
  assert.equal(approved.requests, 1);
  const audit = { attempts: approved.attempts, selectedRoute: approved.route, requirePinnedCertification: true };
  assert.equal(validateRoutingAttempts({ ...audit, certifiedBundle: approved.bundle }).successModel, GOOGLE);

  const revoked = await run(certifiedApi(GOOGLE), ['OWNER-API-TEST']);
  assert.equal(revoked.result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.equal(revoked.requests, 0);

  const pending = certifiedApi(GOOGLE);
  Object.assign(pending.catalog.models.find(item => item.model_id === GOOGLE), { certification_status: 'pending', certification_reference: null });
  const refused = await run(pending);
  assert.equal(refused.result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.equal(refused.requests, 0);
  assert.throws(() => validateRoutingAttempts({ ...audit, certifiedBundle: refused.bundle }), /AUDIT_EVENT_INVALID/);

  const glm = certifiedApi(OLLAMA);
  let hostStarts = 0;
  const invoke = async options => {
    hostStarts++;
    assert.equal(options.maxRetries, 0);
    assert.deepEqual(options.fallbackModels, []);
    assert.equal(options.terminalDefaultModel, undefined);
    return review();
  };
  const normal = await run(glm, [], { model: OLLAMA, invoke });
  assert.equal(normal.result.status, 'failed');
  assert.equal(hostStarts, 0);
  const allowed = await run(glm, [], { model: OLLAMA, glmCanary: true, invoke });
  assert.equal(allowed.result.status, 'success');
  assert.equal(hostStarts, 1);
  const other = await run(certifiedApi(GOOGLE), [], { glmCanary: true, invoke });
  assert.equal(other.result.status, 'failed');
  assert.equal(hostStarts, 1);

  const fixture = nativeFixture(t);
  const { snapshots } = fixture.context.internalContext;
  snapshots.baseTipSha = snapshots.mergeBaseSha;
  const native = await run(glm, [], { model: OLLAMA, glmCanary: true, fixture });
  assert.equal(native.result.status, 'success');
  assert.equal(native.requests, 2);
  assert.equal(validateRoutingAttempts({ attempts: native.attempts, selectedRoute: native.route,
    certifiedBundle: native.bundle, requirePinnedCertification: true }).successModel, OLLAMA);
});

test('workflow exposes the Run Token only to the host step and loads the API host only when configured', () => {
  const workflow = readFileSync(new URL('../ocr-engine.yml', import.meta.url), 'utf8');
  assert.equal(workflow.split('secrets.OCR_REVIEW_GATEWAY_RUN_TOKEN').length, 2);
  const step = workflow.slice(workflow.indexOf('- name: Run Antigravity review host'), workflow.indexOf('- name: Filter known false-positive'));
  assert.match(step, /\.some\(key => process\.env\[key\]\)\s*\? await import\([^)]*review-api-host\.mjs'\)\s*: null/);
  assert.ok(step.indexOf('takeReviewGatewayConfig(process.env)') < step.indexOf('execFileSync('.concat("'git'")));
  assert.match(step, /createReviewApiHost\(\{ gateway: reviewGateway, repoIdentity, trustedInputs,/);
  const sources = [workflow, ...['review-api-host.mjs', 'review-api-routes.mjs'].map(name => readFileSync(new URL(name, import.meta.url), 'utf8'))].join('\n');
  assert.equal(/byok-poc|x-goog-api-key|GEMINI_API_KEY|OLLAMA_API_KEY/i.test(sources), false);
});

// --- OCR Native Mode -------------------------------------------------------

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd,
  GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();

function nativeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'review-api-native-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoPath = join(root, 'repo');
  mkdirSync(join(repoPath, 'src'), { recursive: true });
  git(repoPath, 'init', '-q', '-b', 'main');
  writeFileSync(join(repoPath, 'src/a.js'), 'export const a = 1;\n');
  writeFileSync(join(repoPath, 'src/untouched.js'), 'untouched-canary\n');
  git(repoPath, 'add', '.'); git(repoPath, 'commit', '-qm', 'base');
  const mergeBaseSha = git(repoPath, 'rev-parse', 'HEAD');
  writeFileSync(join(repoPath, 'src/a.js'), 'export const a = 1;\nexport const b = a / 0;\n');
  writeFileSync(join(repoPath, 'src/c.js'), 'export const c = "other-batch-canary";\n');
  git(repoPath, 'add', '.'); git(repoPath, 'commit', '-qm', 'head');
  const headSha = git(repoPath, 'rev-parse', 'HEAD');
  const runTemp = join(root, 'tmp');
  mkdirSync(runTemp);
  const context = { internalContext: { snapshots: { mergeBaseSha, headSha },
    records: [{ id: 'r1', path: 'src/a.js' }, { id: 'r2', path: 'src/a.js' }, { id: 'r3', path: 'src/c.js' }],
    verifiedSelection: { reviewableFiles: [{ path: 'src/a.js' }, { path: 'src/c.js' }], excludedFiles: [] } } };
  return { root, repoPath, runTemp, context, batch: { files: ['src/a.js'], recordIds: ['r1', 'r2'] } };
}

// Stands in for the pinned binary: same argv, config file, HTTP and JSON contract.
function fakeOcr(fixture, scenario = {}) {
  const path = join(fixture.root, 'fake-ocr.mjs');
  const { mergeBaseSha, headSha } = fixture.context.internalContext.snapshots;
  writeFileSync(path, `#!${process.execPath}
import fs from 'node:fs';
const S = ${JSON.stringify(scenario)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(fixture.root, 'calls.jsonl'))}, JSON.stringify({ args, env: process.env,
  config: fs.readFileSync(process.env.OCR_HOME + '/config.json', 'utf8') }) + '\\n');
const files = [{ path: 'src/a.js' }];
const provider = JSON.parse(fs.readFileSync(process.env.OCR_HOME + '/config.json')).custom_providers['ocr-app-gateway'];
if (args.includes('--preview')) {
  if (S.previewSend) {
    await fetch(provider.url + '/chat/completions', { method: 'POST',
      headers: { authorization: 'Bearer ' + provider.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: provider.model, messages: [{ role: 'user', content: 'synthetic preview' }] }) });
  }
  console.log(JSON.stringify({ files: [{ path: 'src/a.js', will_review: true }, { path: 'src/c.js', will_review: S.leak === true }] }));
  process.exit(0);
}
if (S.hang) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); await new Promise(() => {}); }
if (S.crash) {
  // Dies while its request is still in flight. An orphan then tries to send another.
  const url = provider.url + '/chat/completions';
  const send = { method: 'POST', headers: { authorization: 'Bearer ' + provider.api_key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: provider.model, messages: [{ role: 'user', content: 'x' }] }) };
  fetch(url, send).catch(() => {});
  while (!fs.existsSync(S.crash + '/in-flight')) await new Promise(done => setTimeout(done, 5));
  const orphan = async (parent, target, init, marker) => {
    const wait = ms => new Promise(done => setTimeout(done, ms));
    try { while (true) { process.kill(parent, 0); await wait(5); } } catch {}
    await wait(100);
    try { await fetch(target, init); } catch {}
    require('fs').writeFileSync(marker, '');
  };
  const values = [process.pid, url, send, S.crash + '/orphan-done'].map(value => JSON.stringify(value)).join(',');
  (await import('node:child_process')).spawn(process.execPath, ['-e', '(' + orphan + ')(' + values + ')'],
    { detached: true, stdio: 'ignore' }).unref();
  process.exit(1);
}
const names = ['task_done', 'code_comment', 'code_search', 'file_read', 'file_read_diff', 'file_find'];
let ok = true;
for (let i = 0; i < (S.requests ?? 2); i++) {
  const response = await fetch(provider.url + '/chat/completions', { method: 'POST',
    headers: { authorization: 'Bearer ' + provider.api_key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: provider.model, max_completion_tokens: 9, messages: [{ role: 'user', content: 'x'.repeat(S.promptBytes ?? 10) }],
      tools: names.map(name => ({ type: 'function', function: { name } })) }) });
  ok &&= response.status === 200;
}
if (!ok && !S.ignoreErrors) { console.error('provider-body-canary'); process.exit(1); }
const report = { status: 'complete', comments: [{ path: 'src/a.js', content: 'divide by zero', start_line: 2, end_line: 2, severity: 'high' }],
  manifest: { terminal_state: 'complete', input: { resolved_base: '${mergeBaseSha}', resolved_head: '${headSha}' },
    execution: { ocr_version: 'v1.15.2', provider: 'ocr-app-gateway', model: provider.model },
    coverage: { selected: files, completed: files, reused: [], failed: [], waived: [] } } };
for (const [key, value] of Object.entries(S.report ?? {})) {
  const keys = key.split('.'); const last = keys.pop(); keys.reduce((node, name) => node[name], report)[last] = value;
}
if (S.lateSuccess) await new Promise(done => { const timer = setInterval(() => {}, 1000);
  process.on('SIGTERM', () => { clearInterval(timer); done(); }); });
console.log(S.stdout ?? JSON.stringify(report));
`);
  chmodSync(path, 0o700);
  return path;
}

const chat = (extra = {}, message = { role: 'assistant', content: 'ok' }) => ({ model: 'glm-5.3-flash',
  choices: [{ finish_reason: 'stop', message }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }, ...extra });

async function runNative(t, { scenario, fixture = nativeFixture(t), fetchImpl = () => json(chat()), binary, ...options } = {}) {
  const path = binary ?? fakeOcr(fixture, scenario);
  const value = await runModel({ model: OLLAMA, fetchImpl, batch: fixture.batch, ...options, apiOptions: {
    context: fixture.context, repoPath: fixture.repoPath, rulePath, runTemp: fixture.runTemp,
    env: { PATH: process.env.PATH, GITHUB_TOKEN: 'inherited-canary' }, resolveBinary: () => path,
    checkCanaryHead: async () => true, ...options.apiOptions } });
  assert.deepEqual(readdirSync(fixture.runTemp), [], 'temporary OCR home must be removed');
  return { ...value, fixture };
}

function nativeCanary(fixture) {
  const { snapshots } = fixture.context.internalContext;
  return {
    model_id: OLLAMA, repo_id: repoIdentity.repo_id, repository: repoIdentity.full_name,
    head_sha: snapshots.headSha, base_sha: snapshots.mergeBaseSha, data_transfer_approved: true,
    runtime_sha256: reviewApiRuntimeSha256(OLLAMA),
    gateway_identity_sha256: reviewGatewayIdentitySha256(ACCOUNT, 'synthetic-gateway'),
    expires_at: '2027-01-15T01:00:00.000Z', max_requests: 12,
  };
}

test('Canary consumes a single Native invocation and asks the Gateway for one attempt per send', async t => {
  const fixture = nativeFixture(t);
  const glmCanary = nativeCanary(fixture);
  fixture.context.internalContext.snapshots.baseTipSha = glmCanary.base_sha;
  const { result, requests, invokeReviewApi } = await runNative(t, { fixture, apiOptions: { glmCanary } });
  assert.equal(result.status, 'success');
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.headers['cf-aig-max-attempts'] === '1'));
  const replay = await invokeReviewApi({ model: OLLAMA, prompt: PROMPT, timeoutMs: 5_000 });
  assert.equal(replay.failureKind, 'authorization_denied');
  assert.equal(requests.length, 2);
  assert.equal(readFileSync(join(fixture.root, 'calls.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('Canary mismatches spend no requests, and the first rejection cannot trigger more sends', async t => {
  const fixture = nativeFixture(t);
  const glmCanary = nativeCanary(fixture);
  fixture.context.internalContext.snapshots.baseTipSha = glmCanary.base_sha;
  for (const change of [{ repo_id: 8 }, { data_transfer_approved: false }, { max_requests: 13 },
    { head_sha: 'd'.repeat(40) }, { gateway_identity_sha256: 'f'.repeat(64) }, { expires_at: new Date(NOW).toISOString() }]) {
    const denied = await runNative(t, { fixture, apiOptions: { glmCanary: { ...glmCanary, ...change } } });
    assert.equal(denied.requests.length, 0);
    assert.equal(denied.result.status, 'failed');
  }
  for (const [status, expected] of [[401, 1], [429, 1], [200, 12]]) {
    const stopped = await runNative(t, {
      fixture, scenario: { requests: 13, ignoreErrors: true }, apiOptions: { glmCanary },
      fetchImpl: () => json(chat(), status),
    });
    assert.equal(stopped.requests.length, expected);
    assert.equal(stopped.result.status, 'failed');
  }
});

test('Canary stops at a HEAD change between provider requests', async t => {
  const fixture = nativeFixture(t);
  const glmCanary = nativeCanary(fixture);
  fixture.context.internalContext.snapshots.baseTipSha = glmCanary.base_sha;
  let checks = 0;
  const { result, requests } = await runNative(t, {
    fixture, scenario: { requests: 4, ignoreErrors: true },
    apiOptions: { glmCanary, checkCanaryHead: async () => ++checks === 1 },
  });
  assert.equal(requests.length, 1);
  assert.equal(result.status, 'failed');
});

test('Canary HEAD validation is interrupted by the host attempt signal', async t => {
  const fixture = nativeFixture(t);
  const glmCanary = nativeCanary(fixture);
  fixture.context.internalContext.snapshots.baseTipSha = glmCanary.base_sha;
  const controller = new AbortController();
  const startedAt = Date.now();
  const { result, requests } = await runNative(t, {
    fixture,
    hostOptions: { reviewAbortSignal: controller.signal },
    apiOptions: {
      glmCanary,
      checkCanaryHead: async () => {
        controller.abort('HEAD_CHANGED');
        await new Promise(done => setTimeout(done, 300));
        return true;
      },
    },
  });
  assert.equal(result.status, 'failed');
  assert.equal(requests.length, 0);
  assert.ok(Date.now() - startedAt < 250, 'drain must not wait for the HEAD callback');
});

test('Canary cannot send from preview before native file selection has been verified', async t => {
  const fixture = nativeFixture(t);
  const glmCanary = nativeCanary(fixture);
  fixture.context.internalContext.snapshots.baseTipSha = glmCanary.base_sha;
  const { result, requests } = await runNative(t, { fixture, scenario: { previewSend: true }, apiOptions: { glmCanary } });
  assert.equal(requests.length, 0);
  assert.equal(result.status, 'failed');
  assert.equal(readFileSync(join(fixture.root, 'calls.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('Canary rejects Native timeout, invalid model, schema and scope after at most one invocation', async t => {
  const fixture = nativeFixture(t);
  const glmCanary = nativeCanary(fixture);
  fixture.context.internalContext.snapshots.baseTipSha = glmCanary.base_sha;
  for (const options of [
    { scenario: { hang: true }, hostOptions: { timeoutMs: 650, maxRetries: 0 }, wantRequests: 0 },
    { fetchImpl: () => json(chat({ model: 'unexpected' })), wantRequests: 1 },
    { scenario: { stdout: '{"invalid":true}' }, wantRequests: 2 },
    { scenario: { report: { 'comments.0.path': 'src/c.js' } }, wantRequests: 2 },
  ]) {
    const { result, requests, completed } = await runNative(t, { fixture, ...options, apiOptions: { glmCanary } });
    assert.equal(result.status, 'failed');
    assert.equal(requests.length, options.wantRequests);
    assert.equal(completed.length, 1);
  }
});

test('Ollama route reviews the batch through OCR Native Mode and the loopback proxy', async t => {
  const { result, requests, logs, fixture, completed } = await runNative(t);
  assert.equal(result.status, 'success');
  assert.equal(result.coverage, 1);
  assert.deepEqual(result.findings, [{ severity: 'high', path: 'src/a.js', line: 2, message: 'divide by zero' }]);
  assert.equal(completed.length, 1);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url,
      `https://gateway.ai.cloudflare.com/v1/${ACCOUNT}/synthetic-gateway/custom-ollama-cloud/chat/completions`);
    assert.equal(request.url.match(/\/v1\//g).length, 1);
    assert.deepEqual(Object.keys(request.headers).filter(name => /auth|key/i.test(name)), ['cf-aig-authorization']);
    for (const name of ['cf-aig-no-wholesale', 'cf-aig-skip-cache']) assert.equal(request.headers[name], 'true');
    for (const name of ['cf-aig-collect-log', 'cf-aig-collect-log-payload']) assert.equal(request.headers[name], 'false');
    assert.deepEqual(request.body.tools.map(tool => tool.function.name), ['task_done', 'code_comment']);
  }
  assert.match(logs.join('\n'), /pool=ollama_cloud_pro result=ok requests=2 input_tokens=10 output_tokens=4/);
  const calls = readFileSync(join(fixture.root, 'calls.jsonl'), 'utf8');
  assert.equal(calls.includes(TOKEN) || calls.includes('inherited-canary') || calls.includes('gateway.ai.cloudflare.com'), false);
  const [, call] = calls.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(call.args[call.args.indexOf('--exclude') + 1], 'src/c.js');
  assert.equal(JSON.parse(call.config).custom_providers['ocr-app-gateway'].max_retries, 0);
});

test('Native Mode latches the first upstream failure and bounds requests', async t => {
  const limited = await runNative(t, { scenario: { requests: 5, ignoreErrors: true }, fetchImpl: () => json({}, 429) });
  assert.equal(limited.requests.length, 1);
  assert.equal(isRateLimitExhausted(limited.result), true);
  assert.equal(limited.quota.evaluate(OLLAMA).blocked, true);
  assert.equal(limited.quota.evaluate(GOOGLE).blocked, false);
  const many = await runNative(t, { scenario: { requests: 20, ignoreErrors: true } });
  assert.equal(many.requests.length, reviewApiRoute(OLLAMA).max_requests);
  assert.equal(many.result.status, 'failed');
  const large = await runNative(t, { scenario: { promptBytes: 60_001, ignoreErrors: true } });
  assert.equal(large.requests.length, 0);
  assert.equal(large.result.status, 'failed');
});

test('a spawn failure before any request returns the recovery probe and keeps the audit valid', async t => {
  for (const [create, concurrency] of [[createQuotaPoolState, 1], [createParallelQuotaPoolState, 2]]) {
    const quota = create({ config: quotaConfig, ttlMs: 1 });
    const runs = [];
    const step = async options => {
      await new Promise(done => setTimeout(done, 10));
      runs.push(await runNative(t, { quota, ...options }));
      return runs.at(-1);
    };
    await step({ scenario: { ignoreErrors: true }, fetchImpl: () => json({}, 429) });
    const unattested = await step({ apiOptions: { resolveBinary: () => null } });
    assert.deepEqual(unattested.completed.map(item => item.result), ['spawn_failed']);
    assert.equal(unattested.requests.length, 0);
    const recovered = await step({});
    assert.equal(recovered.result.status, 'success', `concurrency ${concurrency}`);
    const journal = runs.flatMap((item, index) => item.events.map(event => ({ ...event, batch_index: index + 1 })))
      .map((event, index) => concurrency > 1 ? { ...event, append_sequence: index + 1 } : event);
    assert.equal(validateQuotaHistory(journal, undefined, concurrency), true);
  }
});

test('a recovery probe spent on a real request is not returned', async t => {
  const quota = createQuotaPoolState({ config: quotaConfig, ttlMs: 1 });
  for (const expected of [1, 1, 0]) {
    const { requests } = await runNative(t, { quota, scenario: { ignoreErrors: true }, fetchImpl: () => json({}, 429) });
    assert.equal(requests.length, expected);
    await new Promise(done => setTimeout(done, 10));
  }
});

test('an OCR crash keeps the admission until its Gateway request settles and records a late 429', async t => {
  const fixture = nativeFixture(t);
  const quota = createParallelQuotaPoolState({ config: quotaConfig });
  let settled = false;
  let next;
  const crashed = await runNative(t, { fixture, quota, scenario: { crash: fixture.root }, fetchImpl: async (_url, { signal }) => {
    if (next) return json({}, 429);
    next = quota.acquire(OLLAMA, undefined, () => {}).then(gate => ({ gate, settled }));
    writeFileSync(join(fixture.root, 'in-flight'), '');
    while (!signal.aborted && !existsSync(join(fixture.root, 'orphan-done'))) await new Promise(done => setTimeout(done, 5));
    settled = true;
    return json({}, 429);
  } });
  assert.equal(crashed.requests.length, 1, 'nothing new is sent after the process exits');
  assert.equal(isRateLimitExhausted(crashed.result), true);
  const waiting = await next;
  assert.equal(waiting.settled, true);
  assert.equal(waiting.gate.reason, 'pool_unavailable');
});

test('waiting for an orphaned Gateway request stays inside the attempt deadline', async t => {
  const fixture = nativeFixture(t);
  const { completed, requests } = await runNative(t, { fixture, scenario: { crash: fixture.root }, hostOptions: { timeoutMs: 1_500 },
    fetchImpl: (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      writeFileSync(join(fixture.root, 'in-flight'), '');
    }) });
  assert.equal(requests.length, 1);
  assert.deepEqual(completed.map(item => item.result), ['timeout']);
});

test('Native Mode rejects unexpected upstream responses even when OCR reports success', async t => {
  const call = name => ({ role: 'assistant', content: '', tool_calls: [{ id: '1', type: 'function', function: { name, arguments: '{}' } }] });
  for (const body of [chat({ model: 'kimi-k2.7-code' }), chat({ usage: undefined }), chat({ choices: [] }),
    chat({ choices: [{ finish_reason: 'length', message: {} }] }),
    chat({ choices: [{ finish_reason: 'tool_calls', message: call('file_read') }] }), '', 'provider-body-canary']) {
    const { result, requests } = await runNative(t, { scenario: { ignoreErrors: true }, fetchImpl: () => json(body) });
    assert.equal(result.status, 'failed');
    assert.equal(requests.length, 1);
  }
});

test('Native Mode requires complete coverage of exactly the batch at the fixed range', async t => {
  const other = [{ path: 'src/a.js' }, { path: 'src/c.js' }];
  for (const report of [{ status: 'partial' }, { 'manifest.input.resolved_head': 'f'.repeat(40) },
    { 'manifest.input.resolved_base': 'f'.repeat(40) }, { 'manifest.execution.ocr_version': 'v1.15.7' },
    { 'manifest.execution.model': 'other' }, { 'manifest.coverage.completed': [] }, { 'manifest.coverage.completed': other },
    { 'manifest.coverage.failed': [{ path: 'src/a.js' }] }, { warnings: [{ type: 'x' }] },
    { comments: [{ path: 'src/c.js', content: 'x', start_line: 1, severity: 'low' }] },
    { comments: [{ path: 'src/a.js', content: 'x', start_line: 0, severity: 'low' }] },
    { comments: [{ path: 'src/a.js', content: 'x', start_line: 1, severity: '' }] }]) {
    const { result } = await runNative(t, { scenario: { report } });
    assert.equal(result.status, 'failed', JSON.stringify(report));
    assert.equal(result.coverage, 0);
  }
  assert.equal((await runNative(t, { scenario: { stdout: 'provider-body-canary' } })).result.status, 'failed');
  assert.equal((await runNative(t, { scenario: { requests: 0 } })).result.status, 'failed');
});

test('Native Mode sends nothing when the scope or binary cannot be proven', async t => {
  const fixture = nativeFixture(t);
  const scopes = [
    { batch: { files: ['src/a.js'], recordIds: ['r1'] } },
    { batch: { files: ['src/a.js', 'src/[x].js'], recordIds: ['r1', 'r2'] } },
    { scenario: { leak: true } },
    { apiOptions: { resolveBinary: resolvePinnedOcrBinary, env: { HOME: fixture.root, PATH: process.env.PATH } } },
  ];
  for (const options of scopes) {
    const { result, requests } = await runNative(t, { fixture, ...options });
    assert.equal(result.status, 'failed');
    assert.equal(requests.length, 0);
  }
  const nested = join(fixture.root, '.local/lib/node_modules/@alibaba-group/ocr-linux-x64/bin');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'opencodereview'), 'tampered');
  assert.equal(resolvePinnedOcrBinary(reviewApiRoute(OLLAMA), { HOME: fixture.root }), null);
});

test('Native Mode stops sending at expiry and refuses a success printed after the deadline', async t => {
  let clock = NOW;
  const expired = await runNative(t, { scenario: { requests: 3, ignoreErrors: true }, apiOptions: { now: () => clock },
    fetchImpl: () => { clock = Date.parse('2027-02-01T00:00:00.000Z'); return json(chat()); } });
  assert.equal(expired.result.status, 'failed');
  assert.equal(expired.requests.length, 1);
  assert.match(expired.logs.join('\n'), /result=certification_expired requests=1/);

  const late = await runNative(t, { scenario: { lateSuccess: true }, hostOptions: { timeoutMs: 1_500 } });
  assert.equal(late.requests.length, 2);
  assert.deepEqual(late.completed.map(item => item.result), ['timeout']);
});

test('Native Mode kills an OCR process that ignores termination', async t => {
  const { result, logs } = await runNative(t, { scenario: { hang: true }, hostOptions: { timeoutMs: 1_500 } });
  assert.equal(result.status, 'failed');
  assert.match(logs.join('\n'), /stage=timeout reason=timeout/);
});

test('forwarding proxy binds loopback, accepts only the chat path and never logs', async t => {
  const lines = [];
  for (const name of ['log', 'error']) t.mock.method(console, name, line => lines.push(line));
  let forwarded = 0;
  const server = await createProxyServer({ port: 0, forward: async () => { forwarded += 1; throw new Error(TOKEN); } });
  t.after(() => server.close());
  assert.equal(server.address().address, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [path, init] of [['/v1/models', {}], ['/other', { method: 'POST', body: '{}' }],
    ['/chat/completions', { method: 'POST', body: 'x' }], ['/chat/completions', { method: 'POST', body: '{}' }]]) {
    const response = await fetch(base + path, init);
    assert.equal(response.status, 400);
    assert.equal((await response.text()).includes(TOKEN), false);
  }
  assert.equal(forwarded, 1);
  assert.deepEqual(lines, []);
});

// Opt-in: runs the real pinned binary against an in-process stub, no network.
const realBinary = process.env.OCR_PINNED_BINARY_FOR_TEST;
test('the real pinned OCR binary satisfies the Native Mode contract', { skip: !realBinary || !existsSync(realBinary) }, async t => {
  assert.equal(createHash('sha256').update(readFileSync(realBinary)).digest('hex'), reviewApiRoute(OLLAMA).ocr_binary_sha256);
  let turn = 0;
  const call = (name, args) => json(chat({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '',
    tool_calls: [{ id: `c${turn}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }));
  const { result, requests } = await runNative(t, { binary: realBinary, hostOptions: { timeoutMs: 20_000 }, fetchImpl: () => {
    turn += 1;
    return turn === 1 ? call('code_comment', { path: 'src/a.js', comments: [{ content: 'divide by zero',
      existing_code: 'export const b = a / 0;', suggestion_code: '', severity: 'high', category: 'bug' }] }) : call('task_done', {});
  } });
  assert.deepEqual(result.findings, [{ severity: 'high', path: 'src/a.js', line: 2, message: 'divide by zero' }]);
  assert.equal(result.coverage, 1);
  assert.equal(requests.length, 2);
  const sent = JSON.stringify(requests.map(request => request.body));
  assert.equal(/untouched-canary|other-batch-canary/.test(sent), false);
  const limited = await runNative(t, { binary: realBinary, hostOptions: { timeoutMs: 20_000 }, fetchImpl: () => json({}, 429) });
  assert.equal(limited.requests.length, 1);
  assert.equal(isRateLimitExhausted(limited.result), true);
});
