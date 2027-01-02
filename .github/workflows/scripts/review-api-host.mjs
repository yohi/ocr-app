import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { parseAgyError } from './agy-error-diagnostic.mjs';
import { createProxyServer } from './llm-proxy.mjs';
import { readApiCertificationBinding } from './pinned-model-certification.mjs';
import { isReviewEgressApproved, reviewApiRoute, reviewApiRuntimeSha256 } from './review-api-routes.mjs';
import { GLM_CANARY_MODEL } from './review-glm-canary.mjs';
import { reviewStopCode } from './review-head-guard.mjs';

const GATEWAY_ORIGIN = 'https://gateway.ai.cloudflare.com/v1';
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 250;
const CLOSE_TIMEOUT_MS = 2_000;
const OCR_PROVIDER = 'ocr-app-gateway';
// Output-only OCR tools. Repository readers (file_read, code_search, ...) would
// widen the data sent beyond the compiled batch, so they are never offered.
const OCR_TOOLS = new Set(['task_done', 'code_comment', 'submit_review_groups']);

// Sent with every request: BYOK only, no cache, no Gateway-side log or payload.
const GATEWAY_HEADERS = Object.freeze({
  'content-type': 'application/json',
  'cf-aig-no-wholesale': 'true',
  'cf-aig-skip-cache': 'true',
  'cf-aig-collect-log': 'false',
  'cf-aig-collect-log-payload': 'false',
});

// OpenAPI subset accepted by generateContent. validateReview stays authoritative.
const GOOGLE_REVIEW_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    schema_version: { type: 'STRING', enum: ['1.0'] },
    mode: { type: 'STRING', enum: ['review'] },
    status: { type: 'STRING', enum: ['success', 'failed'] },
    coverage: { type: 'NUMBER' },
    findings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          severity: { type: 'STRING', enum: ['low', 'medium', 'high', 'critical'] },
          path: { type: 'STRING' },
          line: { type: 'INTEGER' },
          message: { type: 'STRING' },
        },
        required: ['severity', 'path', 'line', 'message'],
      },
    },
    message: { type: 'STRING' },
  },
  required: ['schema_version', 'mode', 'status', 'coverage', 'findings', 'message'],
});

// What a schema 2 certification records instead of the raw account and gateway IDs.
export function reviewGatewayIdentitySha256(accountId, gatewayId) {
  return createHash('sha256').update(JSON.stringify([accountId, gatewayId])).digest('hex');
}

// Moves the Gateway settings out of the environment so that no child process
// (agy, git, OCR) can inherit the Run Token. Returns null unless all are valid.
export function takeReviewGatewayConfig(env = process.env) {
  const accountId = env.OCR_REVIEW_GATEWAY_ACCOUNT_ID ?? '';
  const gatewayId = env.OCR_REVIEW_GATEWAY_ID ?? '';
  const runToken = env.OCR_REVIEW_GATEWAY_RUN_TOKEN ?? '';
  delete env.OCR_REVIEW_GATEWAY_RUN_TOKEN;
  if (!/^[0-9a-f]{32}$/.test(accountId) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(gatewayId)
    || !/^[A-Za-z0-9._~+/=-]{20,512}$/.test(runToken)) return null;
  return Object.freeze({
    identitySha256: reviewGatewayIdentitySha256(accountId, gatewayId),
    endpoint: route => `${GATEWAY_ORIGIN}/${accountId}/${gatewayId}/${route.gateway_provider}/${route.provider_path}`,
    headers: () => ({ ...GATEWAY_HEADERS, 'cf-aig-authorization': `Bearer ${runToken}` }),
  });
}

const denied = () => ({ error: new Error('ROUTING_ACTIVATION_DENIED'), failureKind: 'authorization_denied' });
const invalidOutput = (reason, failureReason = 'invalid_envelope') => ({
  error: new Error('Review API returned an invalid payload'), failureKind: 'invalid_output',
  failureReason, outputFormat: 'unknown', reason,
});
const timedOut = () => ({ error: new Error('Review API host timed out'), failureKind: 'timeout', reason: 'timeout' });

const HTTP_STATUS = Object.freeze({ 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED', 500: 'INTERNAL', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'UNAVAILABLE' });

// Reuses the agy classification so retry, quota marking, fallback and public
// diagnostics behave exactly as they do for an agy provider error.
function httpFailure(status) {
  const agyError = parseAgyError(`AGY_ERROR: ${JSON.stringify({
    status: HTTP_STATUS[status] ?? 'UNKNOWN', code_kind: 'http', error_code: status })}`);
  let message = 'Review API request was rejected';
  if (status === 429) message = 'Review API rate limit';
  else if (status >= 500) message = 'Review API service unavailable';
  return { error: new Error(message), agyError, reason: `http_${status}` };
}

async function readBounded(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// One HTTP request, never retried here: the Host owns retry and fallback.
async function postGateway({ gateway, route, body, signal, fetchImpl, singleAttempt = false }) {
  try {
    const headers = gateway.headers();
    if (singleAttempt) headers['cf-aig-max-attempts'] = '1';
    const response = await fetchImpl(gateway.endpoint(route), {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal,
    });
    if (response.status !== 200) {
      // The provider error body may quote the prompt. Drop it unread.
      try { await response.body?.cancel(); } catch {}
      return { failure: httpFailure(response.status) };
    }
    const text = await readBounded(response);
    if (!text?.trim()) return { failure: invalidOutput('empty_body', 'empty_response') };
    let value;
    try { value = JSON.parse(text); } catch { return { failure: invalidOutput('invalid_json', 'json_parse_failed') }; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { failure: invalidOutput('invalid_envelope') };
    return { value };
  } catch {
    // The cause can contain the URL, hence the account and gateway IDs.
    return { failure: { error: new Error('Review API transport failed'), reason: 'transport' } };
  }
}

const count = value => Number.isSafeInteger(value) && value >= 0;

async function runGoogle({ gateway, route, prompt, signal, fetchImpl, usage }) {
  usage.requests = 1;
  const { value, failure } = await postGateway({ gateway, route, signal, fetchImpl, body: {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: GOOGLE_REVIEW_SCHEMA,
      thinkingConfig: { thinkingLevel: route.thinking_level },
      maxOutputTokens: route.max_output_tokens,
    },
  } });
  if (failure) return failure;
  const metadata = value.usageMetadata;
  if (!count(metadata?.promptTokenCount) || !count(metadata.candidatesTokenCount ?? 0)
    || !count(metadata.thoughtsTokenCount ?? 0)) return invalidOutput('usage_missing');
  usage.inputTokens = metadata.promptTokenCount;
  usage.outputTokens = (metadata.candidatesTokenCount ?? 0) + (metadata.thoughtsTokenCount ?? 0);
  if (value.modelVersion !== route.upstream_model) return invalidOutput('model_mismatch');
  const candidate = value.candidates?.length === 1 ? value.candidates[0] : null;
  if (candidate?.finishReason !== 'STOP') return invalidOutput('finish_reason');
  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  const text = parts.filter(part => part?.thought !== true && typeof part?.text === 'string').map(part => part.text).join('');
  if (!text.trim()) return invalidOutput('empty_text', 'empty_response');
  try { return { parsed: JSON.parse(text), agyError: null }; }
  catch { return invalidOutput('invalid_json', 'json_parse_failed'); }
}

const messageText = message => typeof message?.content === 'string' ? message.content
  : JSON.stringify(message?.content ?? '');

// Serves the local OCR process. Any refusal or upstream failure is latched, so
// a single 429 or timeout ends the run instead of being retried by OCR.
function createOcrForwarder({ gateway, route, nonce, maxPromptBytes, signal, fetchImpl, usage, isAuthorized,
  authorizationExpired, singleAttempt, checkCanaryHead }) {
  const state = { failure: null };
  const inFlight = new Set();
  const acceptedToolCallIds = new Set();
  let closed = false;
  const refused = { status: 400, body: { error: { message: 'REVIEW_API_REQUEST_REFUSED' } } };
  const refuse = failure => {
    state.failure ??= failure;
    return refused;
  };
  const send = async (payload, headers) => {
    if (state.failure) return refuse(state.failure);
    if (headers?.authorization !== `Bearer ${nonce}`) return { status: 401, body: { error: { message: 'UNAUTHORIZED' } } };
    if (payload?.model !== route.upstream_model || payload.stream === true || !Array.isArray(payload.messages)) {
      return refuse(invalidOutput('unexpected_request'));
    }
    const promptBytes = payload.messages.reduce((sum, message) => sum + Buffer.byteLength(messageText(message)), 0);
    if (promptBytes > maxPromptBytes) return refuse(invalidOutput('prompt_budget'));
    if (usage.requests >= route.max_requests) return refuse(invalidOutput('request_limit'));
    if (!isAuthorized()) return refuse(invalidOutput(authorizationExpired));
    if (singleAttempt) {
      let abortHeadCheck;
      const aborted = new Promise(resolveAbort => {
        abortHeadCheck = () => resolveAbort(false);
        if (signal?.aborted) abortHeadCheck();
        else signal?.addEventListener('abort', abortHeadCheck, { once: true });
      });
      let headValid;
      try {
        headValid = await Promise.race([Promise.resolve().then(() => checkCanaryHead()), aborted]);
      } finally {
        signal?.removeEventListener('abort', abortHeadCheck);
      }
      if (!headValid || signal?.aborted) return refuse(invalidOutput('head_validation_failed'));
      if (closed || state.failure || !isAuthorized()) return refuse(state.failure ?? invalidOutput(authorizationExpired));
    }
    usage.requests += 1;
    usage.promptBytes = (usage.promptBytes ?? 0) + promptBytes;
    usage.toolResultObserved ||= payload.messages.some(message => message?.role === 'tool'
      && acceptedToolCallIds.has(message.tool_call_id));
    const tools = (Array.isArray(payload.tools) ? payload.tools : []).filter(tool => OCR_TOOLS.has(tool?.function?.name));
    const { value, failure } = await postGateway({ gateway, route, signal, fetchImpl, singleAttempt, body: {
      model: route.upstream_model, messages: payload.messages, stream: false,
      max_tokens: route.max_output_tokens, ...(tools.length > 0 ? { tools } : {}),
    } });
    if (failure) return refuse(failure);
    if (!count(value.usage?.prompt_tokens) || !count(value.usage?.completion_tokens)) return refuse(invalidOutput('usage_missing'));
    usage.responsesWithUsage = (usage.responsesWithUsage ?? 0) + 1;
    usage.inputTokens += value.usage.prompt_tokens;
    usage.outputTokens += value.usage.completion_tokens;
    if (value.model !== route.upstream_model) return refuse(invalidOutput('model_mismatch'));
    const choice = value.choices?.length === 1 ? value.choices[0] : null;
    if (!['stop', 'tool_calls'].includes(choice?.finish_reason)) return refuse(invalidOutput('finish_reason'));
    const calls = choice.message?.tool_calls ?? [];
    const offered = new Set(tools.map(tool => tool.function.name));
    if (!Array.isArray(calls) || calls.some(call => !offered.has(call?.function?.name))) return refuse(invalidOutput('tool_denied'));
    usage.toolCalls = (usage.toolCalls ?? 0) + calls.length;
    for (const call of calls) {
      if (typeof call.id === 'string') acceptedToolCallIds.add(call.id);
    }
    return { status: 200, body: value };
  };
  state.forward = async (payload, headers) => {
    if (closed) return refused;
    if (singleAttempt && inFlight.size > 0) return refuse(invalidOutput('concurrent_request'));
    const request = send(payload, headers);
    inFlight.add(request);
    try { return await request; } finally { inFlight.delete(request); }
  };
  // Refuses new requests and waits for the sent ones, so that the quota
  // admission outlives them and a late 429 still reaches state.failure. The
  // attempt signal aborts them, which bounds the wait.
  state.drain = async () => {
    closed = true;
    await Promise.allSettled(inFlight);
  };
  return state;
}

// Resolves only after the process is gone, or with closed:false when its exit
// could not be observed.
function runProcess({ binary, args, cwd, env, signal, spawn }) {
  return new Promise(done => {
    let child;
    try { child = spawn(binary, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { done({ closed: true, spawnFailed: true }); return; }
    const chunks = [];
    let size = 0;
    let started = false;
    const timers = [];
    const kill = name => {
      try { process.kill(-child.pid, name); } catch { try { child.kill(name); } catch {} }
    };
    const finish = result => {
      for (const timer of timers) clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      done(result);
    };
    const stop = () => {
      kill('SIGTERM');
      timers.push(setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS));
      timers.push(setTimeout(() => {
        try { child.stdout?.destroy(); child.unref(); } catch {}
        finish({ closed: false });
      }, KILL_GRACE_MS + CLOSE_TIMEOUT_MS));
    };
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size <= MAX_STDOUT_BYTES) chunks.push(chunk);
    });
    child.once('spawn', () => { started = true; });
    child.once('error', () => { if (!started) finish({ closed: true, spawnFailed: true }); });
    child.once('close', code => finish({ closed: true, code,
      stdout: size <= MAX_STDOUT_BYTES ? Buffer.concat(chunks).toString('utf8') : '' }));
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}

// npm installs the platform package either nested or hoisted. Only the exact
// binary this route was defined with may run.
export function resolvePinnedOcrBinary(route, env = process.env) {
  if (typeof env.HOME !== 'string' || !env.HOME.startsWith('/')) return null;
  const scope = join(env.HOME, '.local/lib/node_modules/@alibaba-group');
  for (const path of [
    join(scope, 'open-code-review/node_modules/@alibaba-group/ocr-linux-x64/bin/opencodereview'),
    join(scope, 'ocr-linux-x64/bin/opencodereview'),
  ]) {
    try {
      if (!fs.lstatSync(path).isFile()) continue;
      return createHash('sha256').update(fs.readFileSync(path)).digest('hex') === route.ocr_binary_sha256 ? path : null;
    } catch { /* Try the other npm layout. */ }
  }
  return null;
}

const samePaths = (left, right) => left.length === right.length && new Set(left).size === left.length
  && left.every(path => right.includes(path));
const pathsOf = entries => Array.isArray(entries) ? entries.map(entry => entry?.path) : [];

// OCR reviews whole files of an immutable range. A batch that holds only some
// records of a file, or a path its exclude syntax could misread, is refused.
function nativeScope({ batch, context }) {
  const internal = context?.internalContext;
  const selection = internal?.verifiedSelection;
  const owned = new Set(batch?.recordIds);
  const files = Array.isArray(batch?.files) ? [...batch.files] : [];
  const { mergeBaseSha, headSha } = internal?.snapshots ?? {};
  if (files.length === 0 || ![mergeBaseSha, headSha].every(sha => /^[0-9a-f]{40}$/.test(sha ?? ''))
    || !Array.isArray(internal.records) || !Array.isArray(selection?.reviewableFiles)) return null;
  const records = internal.records.filter(record => files.includes(record.path));
  if (records.length !== owned.size || !records.every(record => owned.has(record.id))) return null;
  const others = [...new Set([...pathsOf(selection.reviewableFiles), ...pathsOf(selection.excludedFiles)])]
    .filter(path => !files.includes(path));
  if (![...files, ...others].every(path => typeof path === 'string' && /^[^\s,*?[\]{}!#\\]+( [^\s,*?[\]{}!#\\]+)*$/.test(path))) return null;
  return { files, others, mergeBaseSha, headSha };
}

function toReview(report, { route, scope }) {
  const manifest = report?.manifest;
  const coverage = manifest?.coverage;
  if (report?.status !== 'complete' || manifest?.terminal_state !== 'complete' || manifest.run_failure
    || manifest.input?.resolved_base !== scope.mergeBaseSha || manifest.input.resolved_head !== scope.headSha
    || manifest.execution?.ocr_version !== route.ocr_version || manifest.execution.provider !== OCR_PROVIDER
    || manifest.execution.model !== route.upstream_model || report.summary?.budget_exceeded === true
    || (report.warnings?.length ?? 0) > 0) return null;
  if (!samePaths(pathsOf(coverage?.completed), scope.files) || !samePaths(pathsOf(coverage.selected), scope.files)
    || ['failed', 'waived', 'reused'].some(key => (coverage[key]?.length ?? 0) > 0)) return null;
  if (!Array.isArray(report.comments) || report.comments.some(comment => !scope.files.includes(comment?.path))) return null;
  return {
    schema_version: '1.0', mode: 'review', status: 'success', coverage: 1, message: '',
    findings: report.comments.map(comment => ({
      severity: comment.severity, path: comment.path, line: comment.start_line, message: comment.content,
    })),
  };
}

// Shared Native adapter. Callers establish their own admission before invoking
// it and supply a guard that is checked at every send.
export async function runOcrNative({ gateway, route, batch, context, repoPath, rulePath, runTemp, maxPromptBytes, env,
  signal, fetchImpl, spawn, resolveBinary, usage, singleAttempt = false, checkCanaryHead, isAuthorized,
  authorizationExpired = 'authorization_expired' }) {
  const scope = nativeScope({ batch, context });
  if (!scope) return invalidOutput('batch_not_whole_files');
  const binary = resolveBinary(route, env);
  if (!binary) return { error: new Error('REVIEW_OCR_BINARY_NOT_ATTESTED'), failureKind: 'spawn_failed', reason: 'ocr_binary' };
  const home = fs.mkdtempSync(join(resolve(runTemp), 'ocr-native-'));
  const nonce = randomBytes(32).toString('hex');
  let previewVerified = false;
  const forwarder = createOcrForwarder({
    gateway, route, nonce, maxPromptBytes, signal, fetchImpl, usage, authorizationExpired, singleAttempt, checkCanaryHead,
    isAuthorized: () => (!singleAttempt || previewVerified) && isAuthorized(),
  });
  let server;
  try {
    server = await createProxyServer({ port: 0, forward: forwarder.forward });
    // OCR only ever sees the loopback URL and a per-run nonce.
    fs.writeFileSync(join(home, 'config.json'), JSON.stringify({ custom_providers: { [OCR_PROVIDER]: {
      api_key: nonce, url: `http://127.0.0.1:${server.address().port}`, protocol: 'openai',
      model: route.upstream_model, timeout_sec: 1800, max_retries: 0,
    } } }), { mode: 0o600, flag: 'wx' });
    const childEnv = { ...Object.fromEntries(['PATH', 'LANG', 'LC_ALL'].filter(key => typeof env[key] === 'string')
      .map(key => [key, env[key]])), HOME: home, OCR_HOME: home, TMPDIR: home, OCR_NO_UPDATE: '1' };
    const args = ['review', '--repo', resolve(repoPath), '--from', scope.mergeBaseSha, '--to', scope.headSha,
      '--rule', resolve(rulePath), '--format', 'json',
      ...(scope.others.length > 0 ? ['--exclude', scope.others.join(',')] : [])];
    const run = extra => runProcess({ binary, args: [...args, ...extra], cwd: home, env: childEnv, signal, spawn });
    const unconfirmed = { error: new Error('PROCESS_EXIT_UNCONFIRMED'), failureKind: 'process_exit_unconfirmed', reason: 'process_exit' };
    const spawnFailed = { error: new Error('REVIEW_OCR_SPAWN_FAILED'), failureKind: 'spawn_failed', reason: 'ocr_spawn' };

    // The preview sends nothing. It proves the selection before any diff leaves.
    const preview = await run(['--preview']);
    if (!preview.closed) return unconfirmed;
    if (preview.spawnFailed) return spawnFailed;
    let selected = [];
    try { selected = JSON.parse(preview.stdout).files.filter(file => file.will_review === true); } catch {}
    if (preview.code !== 0 || !samePaths(pathsOf(selected), scope.files)) return invalidOutput('selection_mismatch');
    if (singleAttempt && forwarder.failure) return forwarder.failure;
    previewVerified = true;

    const review = await run(['--audience', 'agent', '--provider', OCR_PROVIDER, '--model', route.upstream_model,
      '--concurrency', '1', '--effort', route.ocr_effort, '--no-filter']);
    if (!review.closed) return unconfirmed;
    await forwarder.drain();
    if (forwarder.failure) return forwarder.failure;
    if (review.spawnFailed) return spawnFailed;
    if (review.code !== 0) return { error: new Error('OCR native review exited abnormally'), failureKind: 'process_exit',
      exitCode: review.code, exitSignaled: review.code === null, reason: 'process_exit' };
    let report;
    try { report = JSON.parse(review.stdout); } catch { return invalidOutput('invalid_json', 'json_parse_failed'); }
    const parsed = usage.requests > 0 ? toReview(report, { route, scope }) : null;
    return parsed ? { parsed, agyError: null } : invalidOutput('incomplete_review');
  } finally {
    server?.closeAllConnections?.();
    server?.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Creates the API side of the review Host. forBatch(batch) returns the
 * invokeReviewApi callback that antigravity-host calls in place of agy after
 * authorization, certification and quota admission have all passed.
 */
export function createReviewApiHost({ gateway, repoIdentity, trustedInputs, quotaPoolState, context, repoPath, rulePath, runTemp,
  maxPromptBytes, env = process.env, fetchImpl = fetch, spawn = nodeSpawn, resolveBinary = resolvePinnedOcrBinary,
  egressApprovals, glmCanary, checkCanaryHead, now = Date.now, log = line => console.error(line) }) {
  const canary = glmCanary !== undefined;
  const canaryExpiresAt = canary ? Date.parse(glmCanary?.expires_at) : Infinity;
  let nativeInvocationStarted = false;
  const isActive = certification => {
    const time = now();
    return certification.issuedAtMs <= time && time < certification.expiresAtMs && time < canaryExpiresAt;
  };
  const denialReason = (model, route, certification) => {
    if (!route || !gateway) return 'not_configured';
    if (canary && (nativeInvocationStarted || typeof checkCanaryHead !== 'function' ||
      model !== GLM_CANARY_MODEL || glmCanary?.model_id !== model ||
      glmCanary.data_transfer_approved !== true || glmCanary.max_requests !== route.max_requests ||
      glmCanary.runtime_sha256 !== reviewApiRuntimeSha256(model) || glmCanary.gateway_identity_sha256 !== gateway.identitySha256 ||
      glmCanary.repo_id !== repoIdentity?.repo_id || glmCanary.repository !== repoIdentity?.full_name ||
      glmCanary.head_sha !== context?.internalContext?.snapshots?.headSha ||
      glmCanary.base_sha !== context?.internalContext?.snapshots?.baseTipSha)) return 'canary_denied';
    if (!isReviewEgressApproved(route, repoIdentity, egressApprovals)) return 'egress_denied';
    if (quotaPoolState?.diagnosticIdentity?.(model)?.poolId !== route.quota_pool) return 'quota_pool';
    if (!certification) return 'certification_invalid';
    if (certification.gatewayIdentitySha256 !== gateway.identitySha256) return 'gateway_mismatch';
    return isActive(certification) ? null : 'certification_expired';
  };
  const invoke = async ({ model, prompt, timeoutMs, signal, batch }) => {
    const route = reviewApiRoute(model);
    const usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
    const startedAt = performance.now();
    const certification = readApiCertificationBinding({ modelId: model, catalog: trustedInputs?.catalog,
      index: trustedInputs?.index, readEvidence: trustedInputs?.readEvidence });
    let result;
    let reason = denialReason(model, route, certification);
    if (reason) result = denied();
    else {
      if (canary) nativeInvocationStarted = true;
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const run = route.runtime === 'google-generate-content' ? runGoogle : runOcrNative;
      try {
        result = await run({ gateway, route, prompt, batch, context, repoPath, rulePath, runTemp, maxPromptBytes, env,
          signal: combined, fetchImpl, spawn, resolveBinary, usage,
          singleAttempt: canary, checkCanaryHead, isAuthorized: () => !combined.aborted && isActive(certification),
          authorizationExpired: 'certification_expired' });
      } catch { result = { error: new Error('Review API host failed'), reason: 'internal' }; }
      if (result.failureKind !== 'process_exit_unconfirmed') {
        if (signal?.aborted) result = { error: new Error(reviewStopCode(signal)), failureKind: 'review_stopped', reason: 'review_stopped' };
        // Like agy, a result that completes after the deadline is a timeout. The
        // clock also covers a timer that has not been delivered yet.
        else if (timeout.aborted || (result.parsed && performance.now() - startedAt >= timeoutMs)) result = timedOut();
        // The request is already spent, so this is a completed, refused attempt.
        else if (result.parsed && !isActive(certification)) result = invalidOutput('certification_expired');
      }
      reason = result.reason ?? 'ok';
    }
    // Fixed vocabulary and counters only: no URL, header, prompt or body.
    try {
      log(`OCR_REVIEW_API_DIAGNOSTIC model=${route ? model : 'unavailable'} provider=${route?.gateway_provider ?? 'unavailable'} `
        + `auth_route=${route?.auth_route ?? 'unavailable'} pool=${route?.quota_pool ?? 'unavailable'} result=${reason} `
        + `requests=${usage.requests} input_tokens=${usage.inputTokens} output_tokens=${usage.outputTokens} `
        + `elapsed_ms=${Math.round(performance.now() - startedAt)}`);
    } catch { /* Diagnostics never change the verdict. */ }
    const { reason: _reason, ...hostResult } = result;
    return hostResult;
  };
  return Object.freeze({ forBatch: batch => request => invoke({ ...request, batch }) });
}
