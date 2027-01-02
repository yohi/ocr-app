import { spawn as nodeSpawn } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readInstalledCliIdentity } from './load-review-certification.mjs';
import { parseAgyError, formatAgyErrorDiagnostic, isUnambiguousTransientProviderFailure } from './agy-error-diagnostic.mjs';
import { formatModelAttemptDiagnostic, formatQuotaPoolDiagnostic } from './ocr-public-failure.mjs';
import { isSafeTerminalModelId } from './terminal-model-authorization.mjs';
import { redactCredentialShapedModelIds } from './credential-shaped-model-id.mjs';
import { isRateLimitExhausted, markRateLimitExhausted } from './ocr-rate-limit-signal.mjs';
import { markReviewTimeout } from './ocr-review-timeout-signal.mjs';
import { reviewStopCode } from './review-head-guard.mjs';
import { authorizePhaseAAttempt as denyPhaseAAttempt } from './ocr-phase-a-attempt-gate.mjs';
import { isReviewApiModel } from './review-api-routes.mjs';

const SCHEMA_VERSION = '1.0';
const REVIEW_MODE = 'review';
const THREAD_MODE = 'thread';
const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_PRINT_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_CHARS = 1_000_000;
const KILL_GRACE_PERIOD_MS = 25;
const PROCESS_CLOSE_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 1_800_000;
const PHASE_A_DESTINATION = 'antigravity';
const SHA1_PATTERN = /^[0-9a-f]{40}$/i;
const SHA256_PATTERN = /^(?:sha256:)?[0-9a-f]{64}$/i;

export function resolveTimeoutMs(env = process.env, fallback = DEFAULT_TIMEOUT_MS) {
  return parsePositiveInteger(env?.ANTIGRAVITY_TIMEOUT_MS, fallback, MAX_TIMEOUT_MS);
}

export function resolvePrintTimeoutMs(env = process.env, fallback = DEFAULT_PRINT_TIMEOUT_MS) {
  return parsePositiveInteger(env?.ANTIGRAVITY_PRINT_TIMEOUT_MS, fallback, MAX_TIMEOUT_MS);
}

export function normalizeAntigravityModel(model) {
  const trimmed = String(model ?? '').trim();
  if (!trimmed) return 'gemini-3.8-flash-medium';
  if (/^gemini-\d+\.\d+-flash$/i.test(trimmed)) return `${trimmed.toLowerCase()}-medium`;
  return trimmed;
}

function matchesPhaseAAttempt(phaseAAttempt, prompt) {
  if (!phaseAAttempt || typeof phaseAAttempt !== 'object' || Array.isArray(phaseAAttempt)) return false;
  const snapshots = phaseAAttempt.snapshots;
  if (
    typeof prompt !== 'string' ||
    prompt.length === 0 ||
    phaseAAttempt.prompt !== prompt ||
    !Number.isSafeInteger(phaseAAttempt.promptBytes) ||
    phaseAAttempt.promptBytes !== Buffer.byteLength(prompt, 'utf8') ||
    phaseAAttempt.promptBytes <= 0 ||
    phaseAAttempt.promptBytes > 60_000 ||
    typeof phaseAAttempt.promptSha256 !== 'string' ||
    phaseAAttempt.promptSha256 !== createHash('sha256').update(prompt, 'utf8').digest('hex') ||
    phaseAAttempt.destination !== PHASE_A_DESTINATION ||
    typeof phaseAAttempt.batchId !== 'string' ||
    !/^batch-\d{3}-[0-9a-f]{16}$/i.test(phaseAAttempt.batchId) ||
    !SHA256_PATTERN.test(phaseAAttempt.sourceManifestSha256 ?? '') ||
    !SHA1_PATTERN.test(snapshots?.baseTipSha ?? '') ||
    !SHA1_PATTERN.test(snapshots?.mergeBaseSha ?? '') ||
    !SHA1_PATTERN.test(snapshots?.headSha ?? '') ||
    !phaseAAttempt.repoIdentity ||
    !Number.isSafeInteger(phaseAAttempt.repoIdentity.repo_id) ||
    phaseAAttempt.repoIdentity.repo_id <= 0 ||
    typeof phaseAAttempt.repoIdentity.full_name !== 'string' ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(phaseAAttempt.repoIdentity.full_name)
  ) return false;
  return true;
}

export function resolveModel(env = process.env) {
  return normalizeAntigravityModel(env?.OCR_LLM_MODEL || env?.ANTIGRAVITY_MODEL);
}

function sanitize(value) {
  return redactCredentialShapedModelIds(String(value ?? '')
    .replace(/(?:gh[pousr]|github_pat|oauth)[a-z0-9._-]*|(?<![A-Za-z0-9])sk-[a-z0-9_-]{16,}/gi, '[REDACTED]')
    .replace(/bearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
    .replace(/(token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/(["']?(?:access|refresh|id)[_-]?token["']?|oauth[_-]?token)\s*[:=]\s*["']?[^"'\s,;}]+["']?/gi, '$1=[REDACTED]')
    .replace(/\bya29\.[a-z0-9._-]+\b/gi, '[REDACTED]')
    .replace(/\b1\/\/[a-z0-9._~-]+\b/gi, '[REDACTED]'));
}

function sanitizeProgress(value) {
  const cleaned = String(value ?? '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/^::/gm, ': :');
  // Child output shares the Actions log stream with host-owned diagnostics.
  // Escape reserved prefixes so a child cannot forge an indistinguishable row.
  return sanitize(cleaned.replace(
    /^(OCR_MODEL_ATTEMPT|OCR_QUOTA_POOL_DIAGNOSTIC|ANTIGRAVITY_HOST_DIAGNOSTIC|AGY_ERROR_DIAGNOSTIC|ROUTING_AUDIT_DIAGNOSTIC)\b/gm,
    '[agy-progress] $1',
  ));
}

// Only fixed classifications reach Actions logs; never include stdout, stderr, prompts or error text.
function describeOutputFormat(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return 'empty';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json_like';
  if (trimmed.includes('\n{')) return 'mixed_or_stream';
  return 'text';
}

function describePayloadFailure(error, stdout) {
  if (!String(stdout ?? '').trim()) return 'empty_stdout';
  if (error?.message === 'Response text is empty') return 'empty_response';
  if (error instanceof SyntaxError || error?.message === 'No valid JSON object found in response') return 'json_parse_failed';
  return 'invalid_envelope';
}

function failure(mode, message) {
  if (mode === THREAD_MODE) {
    return {
      schema_version: SCHEMA_VERSION,
      mode: THREAD_MODE,
      status: 'failed',
      decision: 'keep',
      reason: '',
      message: sanitize(message),
    };
  }
  return {
    schema_version: SCHEMA_VERSION,
    mode: REVIEW_MODE,
    status: 'failed',
    coverage: 0,
    findings: [],
    message: sanitize(message),
  };
}

function parsePositiveInteger(value, fallback, maximum) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed <= 0) return 1;
  return Math.min(parsed, maximum);
}

export function resolveBatchLimits(env = process.env) {
  return {
    maxDiffChars: parsePositiveInteger(env.ANTIGRAVITY_MAX_DIFF_CHARS, 40_000, 40_000),
    maxFilesPerBatch: parsePositiveInteger(env.ANTIGRAVITY_MAX_FILES_PER_BATCH, 20, 20),
  };
}

function isRelativePath(filePath) {
  return typeof filePath === 'string' && filePath.length > 0 &&
    !filePath.startsWith('/') && !filePath.startsWith('\\') &&
    !filePath.split(/[\\/]+/).includes('..');
}

export function validateReview(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Review output must be an object');
  if (data.schema_version !== SCHEMA_VERSION || data.mode !== REVIEW_MODE) {
    throw new Error('Review output schema or mode is invalid');
  }
  if (!['success', 'skipped', 'failed'].includes(data.status)) throw new Error('Review status is invalid');
  if (typeof data.coverage !== 'number' || data.coverage < 0 || data.coverage > 1) {
    throw new Error('Review coverage must be a number between 0 and 1');
  }
  if (!Array.isArray(data.findings)) throw new Error('Review findings must be an array');
  for (const finding of data.findings) {
    if (!finding || typeof finding !== 'object' || !SEVERITIES.has(finding.severity)) {
      throw new Error('Finding severity is invalid');
    }
    if (!isRelativePath(finding.path) || !Number.isSafeInteger(finding.line) || finding.line <= 0) {
      throw new Error('Finding path or changed-line position is invalid');
    }
    if (typeof finding.message !== 'string' || finding.message.length === 0) {
      throw new Error('Finding message is invalid');
    }
  }
  if (data.message === undefined || data.message === null) {
    data.message = '';
  } else if (typeof data.message !== 'string') {
    throw new Error('Review message is invalid');
  }
  return data;
}

function validateThread(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Thread output must be an object');
  if (data.schema_version !== SCHEMA_VERSION || data.mode !== THREAD_MODE) {
    throw new Error('Thread output schema or mode is invalid');
  }
  if (!['resolve', 'keep'].includes(data.decision) || typeof data.reason !== 'string') {
    throw new Error('Thread decision is invalid');
  }
  return data;
}

function parseJsonFromText(text) {
  if (typeof text !== 'string') {
    throw new Error('Expected string input for JSON parsing');
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error('Response text is empty');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const codeBlockMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (codeBlockMatch) {
      return JSON.parse(codeBlockMatch[1].trim());
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('No valid JSON object found in response');
  }
}

export function extractPayload(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (raw.status === 'ERROR' || raw.status === 'FAILED' || raw.error) {
      throw new Error(raw.error || raw.message || 'Antigravity execution failed');
    }
    if ('response' in raw) {
      if (typeof raw.response === 'string') {
        return parseJsonFromText(raw.response);
      }
      if (typeof raw.response === 'object' && raw.response !== null) {
        return raw.response;
      }
    }
    return raw;
  }
  if (typeof raw === 'string') {
    const streamResult = raw.split(/\r?\n/).filter(Boolean).map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    }).find(event => event?.event === 'result');
    if (streamResult) {
      if (streamResult.result) return extractPayload(streamResult.result);
      throw new Error(streamResult.error || streamResult.message || 'Antigravity stream returned no result');
    }
    const parsed = parseJsonFromText(raw);
    return extractPayload(parsed);
  }
  throw new Error('Invalid payload format');
}

function cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, modelId) {
  if (quotaGate?.recoveryProbe !== true || typeof quotaPoolState?.cancelRecoveryProbe !== 'function') return;
  try {
    quotaPoolState.cancelRecoveryProbe(modelId, quotaGate);
  } catch {
    // Pool accounting is best-effort and must not change review outcomes.
  }
}

async function readChild({ prompt, cwd, timeoutMs, printTimeoutMs, spawn, mode, model, onProgress,
  executablePath, executableIdentity, targetRoot, readCliIdentity, env, routingMode, decisionLlmEnabled,
  reviewModelRoutingEnabled = false,
  authorizeBeforeSpawn, authorizePhaseAAttempt = denyPhaseAAttempt, phaseAAttempt,
  onDiagnostic, attemptIndex, modelCatalog, independentTerminalModel, quotaPoolState, quotaGate, reviewAbortSignal, childEnvironment, invokeReviewApi }) {
  const certifiedRoute = routingMode === 'enforce' || (routingMode === 'off'
    && (decisionLlmEnabled === true || reviewModelRoutingEnabled === true));
  const effectiveModel = normalizeAntigravityModel(model);
  const apiModel = isReviewApiModel(effectiveModel);
  // API routes exist only for certified review routing. Never hand their IDs to
  // agy, and never let a legacy, Shadow, thread or Phase A run reach them.
  if (apiModel && (!certifiedRoute || mode !== REVIEW_MODE || phaseAAttempt !== undefined
    || typeof authorizeBeforeSpawn !== 'function' || typeof invokeReviewApi !== 'function')) {
    cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
    return { error: new Error('ROUTING_ACTIVATION_DENIED'), failureKind: 'authorization_denied' };
  }
  if (phaseAAttempt !== undefined) {
    if (mode !== REVIEW_MODE || !matchesPhaseAAttempt(phaseAAttempt, prompt)
      || typeof authorizePhaseAAttempt !== 'function') {
      cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
      return { error: new Error('PHASE_A_ATTEMPT_DENIED'), failureKind: 'authorization_denied' };
    }
    try {
      const promptSha256 = createHash('sha256').update(prompt, 'utf8').digest('hex');
      if (await authorizePhaseAAttempt({
        activation: phaseAAttempt.activation,
        repoIdentity: phaseAAttempt.repoIdentity,
        snapshots: phaseAAttempt.snapshots,
        mode: routingMode ?? 'off',
        modelId: normalizeAntigravityModel(model),
        destination: phaseAAttempt.destination,
        sourceManifestSha256: phaseAAttempt.sourceManifestSha256,
        batchId: phaseAAttempt.batchId,
        prompt,
        promptBytes: Buffer.byteLength(prompt, 'utf8'),
        promptSha256,
        now: new Date().toISOString(),
      }) !== true) {
        cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
        return { error: new Error('PHASE_A_ATTEMPT_DENIED'), failureKind: 'authorization_denied' };
      }
    } catch {
      cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
      return { error: new Error('PHASE_A_ATTEMPT_DENIED'), failureKind: 'authorization_denied' };
    }
  }
  if (typeof authorizeBeforeSpawn === 'function') {
    try {
      if (await authorizeBeforeSpawn(model) !== true) {
        cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
        return { error: new Error('ROUTING_ACTIVATION_DENIED'), failureKind: 'authorization_denied' };
      }
    } catch {
      cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
      return { error: new Error('ROUTING_AUTHORITY_UNAVAILABLE'), failureKind: 'authorization_denied' };
    }
  }
  if (certifiedRoute && typeof executablePath !== 'string') {
    cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
    return { error: new Error('ROUTING_EXECUTABLE_NOT_ATTESTED'), failureKind: 'spawn_failed' };
  }
  if (certifiedRoute) {
    let currentIdentity;
    try {
      currentIdentity = await readCliIdentity({ env, targetRoot });
    } catch (error) {
      cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
      return { error, failureKind: 'spawn_failed' };
    }
    if (currentIdentity?.resolvedPath !== executablePath
      || currentIdentity?.binarySha256 !== executableIdentity?.binarySha256) {
      cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
      return { error: new Error('ROUTING_EXECUTABLE_NOT_ATTESTED'), failureKind: 'spawn_failed' };
    }
  }
  if (reviewAbortSignal?.aborted || quotaPoolState?.isHalted?.()) {
    cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
    return { error: new Error(reviewStopCode(reviewAbortSignal) ?? 'AUDIT_INCOMPLETE'), failureKind: 'spawn_failed' };
  }
  try {
    const trustedModelIds = Array.isArray(modelCatalog?.models)
      ? modelCatalog.models.map(entry => entry?.model_id)
      : [];
    if (independentTerminalModel === effectiveModel && isSafeTerminalModelId(effectiveModel)) trustedModelIds.push(effectiveModel);
    if (quotaPoolState && quotaGate && typeof quotaPoolState.diagnosticIdentity === 'function') {
      const identity = quotaPoolState.diagnosticIdentity(effectiveModel);
      const event = quotaGate.recoveryProbe ? 'recovery_probe' : 'attempt_started';
      onDiagnostic(formatQuotaPoolDiagnostic({
        event,
        pool: identity?.poolId,
        model: identity?.modelId,
        reason: quotaGate.recoveryProbe ? 'expired' : 'available',
        marks: quotaGate.marks,
        expiresInMs: quotaGate.expiresInMs,
      }));
    }
    onDiagnostic(formatModelAttemptDiagnostic({
      model: effectiveModel, attempt: attemptIndex, trustedModelIds,
    }));
  } catch { /* Diagnostic output is best-effort; never change the verdict. */ }
  if (apiModel) {
    const result = await invokeReviewApi({ model: effectiveModel, prompt, timeoutMs, signal: reviewAbortSignal });
    // Both kinds mean that no request was sent, so the probe is still unspent.
    // The quota audit also counts a spawn_failed probe as returned.
    if (['authorization_denied', 'spawn_failed'].includes(result?.failureKind)) {
      cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
    }
    return result;
  }
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let progressBuffer = '';
    let progressLength = 0;
    let settled = false;
    let terminationResult = null;
    let graceTimer;
    let closeTimer;
    const workspace = resolvePath(cwd);
    let timer;
    let child;
    let childSpawned = false;
    try {
      const command = certifiedRoute ? executablePath : 'agy';
      child = spawn(command, [
        '--add-dir', workspace,
        '--sandbox',
        '--disable-slash-commands',
        '--model', effectiveModel,
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--print-timeout', `${printTimeoutMs}ms`,
      ], {
        cwd,
        ...(childEnvironment ? { env: childEnvironment } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (error) {
      cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
      resolve({ error, failureKind: 'spawn_failed' });
      return;
    }
    const appendOutput = (current, chunk) => {
      if (current.length >= MAX_OUTPUT_CHARS) return current;
      return current + String(chunk).slice(0, MAX_OUTPUT_CHARS - current.length);
    };
    const onStdout = chunk => {
      if (!settled) stdout = appendOutput(stdout, chunk);
    };
    const onStderr = chunk => {
      if (!settled) {
        stderr = appendOutput(stderr, chunk);
        if (typeof onProgress === 'function') {
          progressBuffer = appendOutput(progressBuffer, chunk);
          emitProgressLines();
        }
      }
    };
    const emitProgress = value => {
      if (progressLength >= MAX_OUTPUT_CHARS) return;
      const safeProgress = sanitizeProgress(value);
      const remaining = MAX_OUTPUT_CHARS - progressLength;
      const output = safeProgress.slice(0, remaining);
      if (!output) return;
      try {
        onProgress(output);
      } catch {
        // Progress output is best-effort and must not change review results.
      }
      progressLength += output.length;
    };
    const emitProgressLines = () => {
      const lines = progressBuffer.split('\n');
      progressBuffer = lines.pop() ?? '';
      for (const line of lines) emitProgress(`${line}\n`);
    };
    const flushProgress = () => {
      if (progressBuffer) emitProgress(progressBuffer);
      progressBuffer = '';
    };
    const removeOutputListeners = () => {
      child?.stdout?.removeListener('data', onStdout);
      child?.stderr?.removeListener('data', onStderr);
    };
    const killProcessTree = signal => {
      try {
        if (Number.isInteger(child.pid) && child.pid > 0) {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch {
        // The process or its group is already gone; preserve the timeout result.
      }
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      clearTimeout(closeTimer);
      reviewAbortSignal?.removeEventListener('abort', onReviewAbort);
      removeOutputListeners();
      resolve(result);
    };
    const terminate = result => {
      if (settled || terminationResult) return;
      if (!childEnvironment) {
        // Preserve the existing sequential termination behavior.
        finish(result);
        killProcessTree('SIGTERM');
        setTimeout(() => killProcessTree('SIGKILL'), KILL_GRACE_PERIOD_MS);
        return;
      }
      // Parallel admission stays held until close, not merely signal delivery.
      terminationResult = result;
      clearTimeout(timer);
      reviewAbortSignal?.removeEventListener('abort', onReviewAbort);
      removeOutputListeners();
      graceTimer = setTimeout(() => {
        if (settled) return;
        closeTimer = setTimeout(() => {
          if (settled) return;
          // No observed exit: retain the admission and stop the entire run.
          // Detach local handles so a non-closing pipe cannot hang the job.
          finish({ error: new Error('PROCESS_EXIT_UNCONFIRMED'), failureKind: 'process_exit_unconfirmed' });
          for (const stream of [child.stdin, child.stdout, child.stderr]) {
            try { stream?.destroy?.(); } catch {}
          }
          try { child.unref?.(); } catch {}
        }, PROCESS_CLOSE_TIMEOUT_MS);
        killProcessTree('SIGKILL');
      }, KILL_GRACE_PERIOD_MS);
      killProcessTree('SIGTERM');
    };
    const onReviewAbort = () => terminate({ error: new Error(reviewStopCode(reviewAbortSignal)), failureKind: 'review_stopped' });
    timer = setTimeout(() => {
      terminate({ error: new Error('Antigravity host timed out'), failureKind: 'timeout' });
    }, timeoutMs);

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('spawn', () => {
      childSpawned = true;
    });
    child.once('error', error => {
      if (settled || terminationResult) return;
      if (childEnvironment && childSpawned) { terminate({ error }); return; }
      if (!childSpawned) cancelQuotaRecoveryProbe(quotaPoolState, quotaGate, model);
      flushProgress();
      finish({ error, failureKind: 'spawn_failed', quotaProbeConsumed: childSpawned });
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      if (terminationResult) { finish(terminationResult); return; }
      flushProgress();
      if (code !== 0) {
        const errorDetail = stderr.trim() ? `: ${stderr.trim()}` : '';
        finish({
          error: new Error(`Antigravity host exited with ${signal || `code ${code}`}${errorDetail}`),
          failureKind: 'process_exit',
          agyError: parseAgyError(stderr),
          exitCode: Number.isInteger(code) ? code : null,
          exitSignaled: signal !== null && signal !== undefined,
        });
        return;
      }
      try {
        const parsed = extractPayload(stdout);
        finish({ parsed, agyError: parseAgyError(stderr) });
      } catch (err) {
        const errorDetail = stderr.trim() ? ` (stderr: ${stderr.trim()})` : '';
        finish({
          error: new Error(`Antigravity host returned malformed JSON: ${err.message}${errorDetail}`),
          failureKind: 'invalid_output',
          outputFormat: describeOutputFormat(stdout),
          failureReason: describePayloadFailure(err, stdout),
        });
      }
    });
    const onInputError = error => {
      if (settled || terminationResult) return;
      if (childEnvironment) terminate({ error });
      else finish({ error });
    };
    child.stdin.once('error', onInputError);
    const inputLine = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
    if (phaseAAttempt !== undefined) {
      let decodedPrompt;
      try {
        decodedPrompt = JSON.parse(inputLine)?.message?.content;
      } catch { /* Decode failure is handled as an authorization denial. */ }
      if (!matchesPhaseAAttempt(phaseAAttempt, prompt) || decodedPrompt !== prompt) {
        const denied = { error: new Error('PHASE_A_PROMPT_MISMATCH'), failureKind: 'authorization_denied' };
        if (childEnvironment) terminate(denied);
        else { finish(denied); killProcessTree('SIGTERM'); }
        return;
      }
    }
    reviewAbortSignal?.addEventListener('abort', onReviewAbort, { once: true });
    if (reviewAbortSignal?.aborted) { onReviewAbort(); return; }
    if (childEnvironment) {
      try { child.stdin.write(inputLine); child.stdin.end(); }
      catch (error) { onInputError(error); }
    } else {
      child.stdin.write(inputLine);
      child.stdin.end();
    }
  });
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 3000;

function isTransientError(errorMessage) {
  return /context canceled|resource has been exhausted|rate limit|quota|503|502|500|econnreset|etimedout|required the ["']command["'] permission that headless mode cannot prompt for.*auto-denied/i.test(errorMessage);
}

function isFallbackError(errorMessage) {
  return /no capacity|temporarily unavailable|service unavailable|host timed out|print timed out|resource has been exhausted|rate limit|quota|503|502|500|econnreset|etimedout/i.test(errorMessage);
}

export function resolveRetryDelay({ category, retryDelayMs = DEFAULT_RETRY_DELAY_MS, attempt = 1 } = {}) {
  const base = Number.isFinite(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : DEFAULT_RETRY_DELAY_MS;
  const count = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1;
  if (category === 'rate_limited') return Math.min(30_000, base * 2 ** Math.min(count - 1, 10));
  return base * count;
}


async function runMode({
  prompt,
  cwd,
  timeoutMs,
  spawn = nodeSpawn,
  mode,
  env = process.env,
  model,
  fallbackModel,
  fallbackModels,
  modelCatalog,
  terminalDefaultModel,
  independentTerminalModel,
  routingMode = 'off',
  selectedStrategy,
  strategyCeiling,
  runAttemptId,
  onAttemptEvent,
  onAttemptReceipt,
  maxRetries = parsePositiveInteger(env?.ANTIGRAVITY_MAX_RETRIES, DEFAULT_MAX_RETRIES, 5),
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  printTimeoutMs,
  onProgress,
  onDiagnostic = line => console.error(line),
  executablePath,
  executableIdentity,
  targetRoot,
  readCliIdentity = readInstalledCliIdentity,
  authorizeBeforeSpawn,
  authorizePhaseAAttempt = denyPhaseAAttempt,
  phaseAAttempt,
  onPhaseAAttemptReceipt,
  decisionLlmEnabled = false,
  reviewModelRoutingEnabled = false,
  quotaPoolState,
  reviewAbortSignal,
  childEnvironment,
  invokeReviewApi,
}) {
  const certifiedRoute = routingMode === 'enforce' || (routingMode === 'off'
    && (decisionLlmEnabled === true || reviewModelRoutingEnabled === true));
  const auditId = typeof runAttemptId === 'string' && /^[a-f0-9]{32}$/i.test(runAttemptId)
    ? runAttemptId
    : randomBytes(16).toString('hex');
  const parallelQuota = certifiedRoute && quotaPoolState?.parallel === true;
  let auditIncomplete = false;
  let attemptIndex = 0;
  const emitEvent = (event, index, currentModel, result, duration, hostStatus, quota) => {
    if (typeof onAttemptEvent !== 'function') {
      if (certifiedRoute) auditIncomplete = true;
      return;
    }
    try {
      onAttemptEvent({
        schema_version: '1',
        run_attempt_id: auditId,
        attempt_index: index,
        event,
        model: currentModel,
        result,
        timestamp: new Date().toISOString(),
        duration_ms: duration,
        host_status: hostStatus,
        ...(quota ? { quota } : {}),
        ...(parallelQuota ? { quota_protocol: 'parallel-v1' } : {}),
      });
    } catch {
      if (certifiedRoute) auditIncomplete = true;
    }
  };
  const complete = result => {
    const status = result.status;
    if (routingMode === 'shadow' || certifiedRoute) {
      emitEvent('host_completed', null, null, null, null, status);
    }
    if (certifiedRoute && auditIncomplete) {
      const incomplete = failure(mode, 'AUDIT_INCOMPLETE');
      return isRateLimitExhausted(result) ? markRateLimitExhausted(incomplete) : incomplete;
    }
    return result;
  };
  const fixedFailure = code => complete(failure(mode, code));
  if (reviewAbortSignal?.aborted) return fixedFailure(reviewStopCode(reviewAbortSignal));
  const recordPhaseAttempt = ({ attemptIndex: index, modelId, status } = {}) => {
    if (typeof onAttemptReceipt === 'function') {
      try {
        onAttemptReceipt({
          attemptIndex: index,
          modelId: normalizeAntigravityModel(modelId),
          status,
        });
      } catch {
        return false;
      }
    }
    if (phaseAAttempt === undefined) return true;
    try {
      onPhaseAAttemptReceipt({
        attemptIndex: index,
        modelId: normalizeAntigravityModel(modelId),
        status,
      });
      return true;
    } catch {
      return false;
    }
  };
  const usableQuotaPoolState = quotaPoolState
    && (parallelQuota ? typeof quotaPoolState.acquire === 'function' && typeof quotaPoolState.release === 'function'
      && typeof quotaPoolState.halt === 'function' && typeof quotaPoolState.isHalted === 'function'
      : typeof quotaPoolState.evaluate === 'function')
    && typeof quotaPoolState.observeRateLimited === 'function'
    && typeof quotaPoolState.observeSuccess === 'function'
    && typeof quotaPoolState.observeOtherFailure === 'function'
    && typeof quotaPoolState.cancelRecoveryProbe === 'function'
    && typeof quotaPoolState.diagnosticIdentity === 'function'
    ? quotaPoolState
    : null;
  const quotaEvidence = (kind, state, recoveryProbe = false) => ({
    kind,
    marks: state.marks,
    expires_at_ms: state.expiresAtMs,
    expires_in_ms: state.expiresInMs,
    evaluated_at_ms: state.evaluatedAtMs,
    recovery_probe: recoveryProbe,
  });
  const emitQuotaPoolEvent = ({ event, modelId, reason, marks = 0, expiresInMs = null } = {}) => {
    if (!usableQuotaPoolState) return;
    try {
      const identity = usableQuotaPoolState.diagnosticIdentity(modelId);
      const line = formatQuotaPoolDiagnostic({
        event,
        pool: identity?.poolId,
        model: identity?.modelId,
        reason,
        marks,
        expiresInMs,
      });
      if (line) onDiagnostic(line);
    } catch {
      // Pool diagnostics are best-effort and must never change review outcomes.
    }
  };

  if (typeof prompt !== 'string' || prompt.length === 0) return fixedFailure(certifiedRoute ? 'INVALID_REVIEW_INPUT' : 'Prompt is required');
  if (typeof cwd !== 'string' || cwd.length === 0) return fixedFailure(certifiedRoute ? 'INVALID_REVIEW_INPUT' : 'Trusted working directory is required');
  if (phaseAAttempt !== undefined && mode !== REVIEW_MODE) return fixedFailure('PHASE_A_REVIEW_MODE_INVALID');
  if (phaseAAttempt !== undefined && typeof onPhaseAAttemptReceipt !== 'function') {
    return fixedFailure('PHASE_A_RECEIPT_UNAVAILABLE');
  }
  const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : resolveTimeoutMs(env);
  const effectivePrintTimeoutMs = typeof printTimeoutMs === 'number' && Number.isFinite(printTimeoutMs) && printTimeoutMs > 0
    ? printTimeoutMs
    : resolvePrintTimeoutMs(env);
  const effectiveModel = model ? normalizeAntigravityModel(model) : resolveModel(env);
  const terminalFlowEnabled = routingMode === 'off' && decisionLlmEnabled === true;
  let terminalCandidateEnabled = terminalFlowEnabled && typeof terminalDefaultModel === 'string';
  const terminalModel = terminalCandidateEnabled ? resolveModel(env) : null;
  let fallbackCandidates;
  if (certifiedRoute) {
    const catalogModels = Array.isArray(modelCatalog?.models) ? modelCatalog.models : [];
    const byId = new Map(catalogModels.map(entry => [entry?.model_id, entry]));
    const primary = byId.get(effectiveModel);
    const rank = { fast: 0, deep: 1 };
    const eligible = entry => entry?.certification_status === 'certified' &&
      Number.isInteger(rank[entry.capability_tier]);
    const hasCeiling = strategyCeiling !== undefined;
    if (hasCeiling && (!Object.hasOwn(rank, strategyCeiling) || !Object.hasOwn(rank, selectedStrategy) ||
        rank[selectedStrategy] > rank[strategyCeiling] || !eligible(primary) ||
        rank[primary.capability_tier] < rank[selectedStrategy] ||
        rank[primary.capability_tier] > rank[strategyCeiling])) {
      return fixedFailure('INVALID_FALLBACK_MODELS');
    }
    if (!Object.hasOwn(arguments[0] ?? {}, 'fallbackModels') || !Array.isArray(fallbackModels) ||
        typeof onAttemptEvent !== 'function' || !eligible(primary)) {
      return fixedFailure('INVALID_FALLBACK_MODELS');
    }
    const allowedFallbacks = new Set(primary.allowed_fallbacks ?? []);
    const seen = new Set([effectiveModel]);
    fallbackCandidates = [];
    for (const id of fallbackModels) {
      const entry = typeof id === 'string' ? byId.get(id) : null;
      if (!entry || !eligible(entry) || seen.has(id) || !allowedFallbacks.has(id) ||
          rank[entry.capability_tier] < rank[primary.capability_tier] ||
          (hasCeiling && (rank[entry.capability_tier] < rank[selectedStrategy] ||
            rank[entry.capability_tier] > rank[strategyCeiling]))) {
        return fixedFailure('INVALID_FALLBACK_MODELS');
      }
      seen.add(id);
      fallbackCandidates.push(normalizeAntigravityModel(id));
    }
    // Only off+Decision mode can use a final default-model attempt.
    // The run-scoped terminal model is the final candidate. Its eligibility is
    // checked only if reached, so an unapproved terminal model cannot prevent
    // an otherwise valid primary review from succeeding.
    if (terminalCandidateEnabled && terminalDefaultModel !== terminalModel) {
      return fixedFailure('INVALID_FALLBACK_MODELS');
    }
    if (terminalCandidateEnabled && hasCeiling) {
      const terminalEntry = byId.get(terminalModel);
      const independentlyAuthorizedCandidate = independentTerminalModel === terminalModel &&
        isSafeTerminalModelId(terminalModel) && typeof authorizeBeforeSpawn === 'function';
      if ((!eligible(terminalEntry) && !independentlyAuthorizedCandidate) ||
          !Object.hasOwn(rank, terminalEntry?.capability_tier) ||
          rank[terminalEntry.capability_tier] < rank[selectedStrategy] ||
          rank[terminalEntry.capability_tier] > rank[strategyCeiling]) {
        terminalCandidateEnabled = false;
      }
    }
  } else {
    const configuredFallbackModel = fallbackModel || env?.ANTIGRAVITY_FALLBACK_MODEL;
    fallbackCandidates = configuredFallbackModel ? [normalizeAntigravityModel(configuredFallbackModel)] : [];
  }
  const standardModels = [effectiveModel, ...fallbackCandidates]
    .filter((candidate, index, candidates) => candidate && candidates.indexOf(candidate) === index);
  // Re-try default as the final candidate even when it was initially selected.
  const models = terminalCandidateEnabled ? [...standardModels, terminalModel] : standardModels;
  const progressSink = certifiedRoute ? undefined : onProgress;
  const emitSafeFailureDiagnostic = (childResult, validatedResult, attemptIndex) => {
    if (!certifiedRoute) return;
    let stage = 'host_execution';
    let reason = 'host_error';
    let outputFormat = 'unknown';
    let exitCode = 'na';
    if (childResult.failureKind === 'process_exit') {
      stage = 'process_exit';
      reason = childResult.exitSignaled ? 'terminated_by_signal' : 'nonzero_exit';
      exitCode = Number.isInteger(childResult.exitCode) && childResult.exitCode >= 0 && childResult.exitCode <= 255
        ? String(childResult.exitCode) : 'na';
    } else if (childResult.failureKind === 'spawn_failed') {
      stage = 'spawn';
      reason = 'spawn_failed';
    } else if (childResult.failureKind === 'timeout') {
      stage = 'timeout';
      reason = 'timeout';
    } else if (childResult.failureKind === 'invalid_output') {
      stage = 'payload_parse';
      reason = ['empty_stdout', 'empty_response', 'json_parse_failed', 'invalid_envelope']
        .includes(childResult.failureReason) ? childResult.failureReason : 'invalid_envelope';
      outputFormat = ['empty', 'json_like', 'mixed_or_stream', 'text']
        .includes(childResult.outputFormat) ? childResult.outputFormat : 'unknown';
    } else if (!childResult.error && !validatedResult) {
      stage = 'schema_validation';
      reason = 'invalid_schema';
      outputFormat = 'parsed_json';
    } else if (validatedResult?.status === 'failed') {
      stage = 'model_result';
      reason = 'failed_status';
      outputFormat = 'parsed_json';
    }
    // The entire line consists of static enums, a bounded exit code and our attempt counter.
    try {
      onDiagnostic(`ANTIGRAVITY_HOST_DIAGNOSTIC stage=${stage} reason=${reason} output_format=${outputFormat} exit_code=${exitCode} attempt=${attemptIndex}`);
      const provider = formatAgyErrorDiagnostic(childResult.agyError, attemptIndex);
      if (provider) onDiagnostic(provider);
    } catch {
      // Diagnostic logging is best effort; it never changes authorization or review results.
    }
  };

  const attempts = Math.max(1, maxRetries + 1);
  let allCandidatesRateLimited = true;
  for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
    if (reviewAbortSignal?.aborted) return fixedFailure(reviewStopCode(reviewAbortSignal));
    const currentModel = models[modelIndex];
    let candidateRateLimited = false;
    const candidateFailure = message => {
      const result = failure(mode, message);
      return mode === REVIEW_MODE && modelIndex === models.length - 1
        && allCandidatesRateLimited && candidateRateLimited
        ? markRateLimitExhausted(result)
        : result;
    };
    let quotaGate = null;
    if (usableQuotaPoolState && !parallelQuota) {
      try {
        quotaGate = usableQuotaPoolState.evaluate(currentModel);
      } catch {
        quotaGate = null;
      }
      if (quotaGate?.blocked === true) {
        candidateRateLimited = true;
        emitQuotaPoolEvent({
          event: 'candidate_skipped',
          modelId: currentModel,
          reason: quotaGate.reason === 'probes_exhausted' ? 'probes_exhausted' : 'pool_unavailable',
          marks: quotaGate.marks,
          expiresInMs: quotaGate.expiresInMs,
        });
        if (certifiedRoute) {
          emitEvent('candidate_skipped', null, normalizeAntigravityModel(currentModel),
            quotaGate.reason === 'probes_exhausted' ? 'probes_exhausted' : 'pool_unavailable',
            null, null, quotaEvidence('skipped', quotaGate));
          if (auditIncomplete) return fixedFailure('AUDIT_INCOMPLETE');
        }
        continue;
      }
    }
    let recoveryProbe = quotaGate?.recoveryProbe === true;
    // Model approval is required before, not after, the last-resort attempt.
    if (certifiedRoute && terminalCandidateEnabled && modelIndex === models.length - 1) {
      const entry = modelCatalog?.models?.find(item => item?.model_id === currentModel);
      const independent = independentTerminalModel === currentModel && isSafeTerminalModelId(currentModel) &&
        typeof authorizeBeforeSpawn === 'function';
      if (!independent && (entry?.certification_status !== 'certified' || !['fast', 'deep'].includes(entry.capability_tier))) {
        cancelQuotaRecoveryProbe(usableQuotaPoolState, quotaGate, currentModel);
        return fixedFailure('INVALID_FALLBACK_MODELS');
      }
    }
    let shouldFallback = false;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (reviewAbortSignal?.aborted) {
        cancelQuotaRecoveryProbe(usableQuotaPoolState, quotaGate, currentModel);
        return fixedFailure(reviewStopCode(reviewAbortSignal));
      }
      let currentIndex, startedAt;
      const startAttempt = gate => {
        currentIndex = ++attemptIndex;
        startedAt = Date.now();
        if (routingMode === 'shadow' || certifiedRoute) {
          emitEvent('attempt_started', currentIndex, normalizeAntigravityModel(currentModel), null, null, null,
            parallelQuota ? quotaEvidence('admitted', gate, gate.recoveryProbe) : undefined);
        }
      };
      if (parallelQuota) {
        if (!usableQuotaPoolState) return fixedFailure('AUDIT_INCOMPLETE');
        quotaGate = await usableQuotaPoolState.acquire(currentModel, reviewAbortSignal, gate => {
          if (gate.blocked) {
            candidateRateLimited = true;
            emitQuotaPoolEvent({ event: 'candidate_skipped', modelId: currentModel, reason: gate.reason,
              marks: gate.marks, expiresInMs: gate.expiresInMs });
            emitEvent('candidate_skipped', null, normalizeAntigravityModel(currentModel),
              gate.reason, null, null, quotaEvidence('skipped', gate));
          } else startAttempt(gate);
        });
        if (!quotaGate) return fixedFailure(reviewStopCode(reviewAbortSignal) ?? 'AUDIT_INCOMPLETE');
        if (quotaGate.blocked) {
          if (auditIncomplete) return fixedFailure('AUDIT_INCOMPLETE');
          shouldFallback = true;
          break;
        }
        recoveryProbe = quotaGate.recoveryProbe;
      } else startAttempt(quotaGate);
      let retainAdmission = false;
      try {
      if (certifiedRoute && auditIncomplete) {
        cancelQuotaRecoveryProbe(usableQuotaPoolState, quotaGate, currentModel);
        return fixedFailure('AUDIT_INCOMPLETE');
      }
      let childResult;
      try {
        childResult = await readChild({
          prompt,
          cwd,
          timeoutMs: effectiveTimeoutMs,
          printTimeoutMs: effectivePrintTimeoutMs,
          spawn,
          mode,
          model: currentModel,
          onProgress: progressSink,
          executablePath,
          executableIdentity,
          targetRoot,
          readCliIdentity,
          env,
          routingMode,
          decisionLlmEnabled,
          reviewModelRoutingEnabled,
          authorizeBeforeSpawn,
          authorizePhaseAAttempt,
          phaseAAttempt,
          onDiagnostic,
          attemptIndex: currentIndex,
          modelCatalog,
          independentTerminalModel,
          quotaPoolState: usableQuotaPoolState,
          quotaGate,
          reviewAbortSignal,
          childEnvironment,
          invokeReviewApi,
        });
      } catch (error) {
        childResult = { error };
      }
      if (parallelQuota && childResult.failureKind === 'process_exit_unconfirmed') {
        retainAdmission = true;
        usableQuotaPoolState.halt();
        // A close was not observed. Do not fabricate attempt_completed or
        // allow a timeout recovery/fallback to reuse the same worker.
        auditIncomplete = true;
        recordPhaseAttempt({ attemptIndex: currentIndex, modelId: currentModel, status: 'failed' });
        return fixedFailure('AUDIT_INCOMPLETE');
      }
      let attemptResult;
      let validatedResult;
      let validationMessage;
      const executableNotAttested = certifiedRoute &&
        childResult.error?.message === 'ROUTING_EXECUTABLE_NOT_ATTESTED';
      if (childResult.failureKind === 'authorization_denied' || executableNotAttested) {
        if (executableNotAttested) {
          emitEvent('attempt_completed', currentIndex, normalizeAntigravityModel(currentModel),
            'spawn_failed', Date.now() - startedAt, null);
        }
        if (!recordPhaseAttempt({
          attemptIndex: currentIndex,
          modelId: currentModel,
          status: executableNotAttested ? 'failed' : 'denied',
        })) return complete(failure(mode,
          phaseAAttempt === undefined ? 'ATTEMPT_RECEIPT_UNAVAILABLE' : 'PHASE_A_RECEIPT_UNAVAILABLE'));
        return complete(failure(mode, childResult.error.message));
      }
      if (childResult.error) {
        if (childResult.failureKind === 'spawn_failed') attemptResult = 'spawn_failed';
        else if (childResult.failureKind === 'timeout') attemptResult = 'timeout';
        else {
          const message = childResult.error.message;
          if (isFallbackError(message)) attemptResult = 'model_reported_failure';
          else if (/timed out|etimedout/i.test(message)) attemptResult = 'timeout';
          else if (childResult.failureKind === 'invalid_output' || /malformed JSON|JSON|payload|Invalid payload/i.test(message)) attemptResult = 'invalid_output';
          else attemptResult = 'transport_error';
        }
      } else {
        try {
          if (mode === THREAD_MODE) {
            const data = validateThread(childResult.parsed);
            validatedResult = { ...data, status: 'success', message: '' };
          } else {
            validatedResult = validateReview(childResult.parsed);
          }
          if (validatedResult.status === 'skipped') attemptResult = 'host_skipped';
          else if (validatedResult.status === 'failed') attemptResult = 'model_reported_failure';
          else attemptResult = 'host_validated_success';
        } catch (error) {
          attemptResult = 'invalid_output';
          validationMessage = error.message;
        }
      }
      const agyError = childResult.agyError;
      const rateLimited = !validatedResult && (agyError?.category === 'rate_limited'
        || agyError?.status === 'RESOURCE_EXHAUSTED'
        || (agyError?.codeKind === 'http' && agyError?.errorCode === '429'));
      candidateRateLimited = rateLimited;
      let quota;
      const probeConsumed = recoveryProbe &&
        (childResult.failureKind !== 'spawn_failed' || childResult.quotaProbeConsumed === true);
      if (usableQuotaPoolState) {
        try {
          if (rateLimited) {
            const marked = usableQuotaPoolState.observeRateLimited(currentModel, quotaGate);
            if (certifiedRoute) quota = quotaEvidence('marked', marked, probeConsumed);
            emitQuotaPoolEvent({
              event: 'pool_marked',
              modelId: currentModel,
              reason: 'rate_limited',
              marks: marked.marks,
              expiresInMs: marked.expiresInMs,
            });
          } else if (validatedResult?.status === 'success') {
            const cleared = usableQuotaPoolState.observeSuccess(currentModel, quotaGate);
            if (cleared.cleared) {
              emitQuotaPoolEvent({
                event: 'pool_cleared',
                modelId: currentModel,
                reason: 'recovered',
                marks: cleared.marks,
              });
            }
          } else {
            const cleared = usableQuotaPoolState.observeOtherFailure(currentModel, quotaGate);
            if (cleared.cleared) {
              emitQuotaPoolEvent({
                event: 'pool_cleared',
                modelId: currentModel,
                reason: 'probe_non_rate_limited',
                marks: cleared.marks,
              });
            }
          }
        } catch {
          // Pool accounting cannot authorize, fabricate, or invalidate a review.
        }
      }
      if (certifiedRoute && !quota && probeConsumed) quota = quotaEvidence('probe_consumed', quotaGate, true);
      if (routingMode === 'shadow' || certifiedRoute) {
        emitEvent('attempt_completed', currentIndex, normalizeAntigravityModel(currentModel), attemptResult, Date.now() - startedAt, null, quota);
        if (certifiedRoute && auditIncomplete) return complete(candidateFailure('AUDIT_INCOMPLETE'));
      }
      if (!recordPhaseAttempt({
        attemptIndex: currentIndex,
        modelId: currentModel,
        status: attemptResult === 'host_validated_success' ? 'success' : 'failed',
      })) return complete(failure(mode,
        phaseAAttempt === undefined ? 'ATTEMPT_RECEIPT_UNAVAILABLE' : 'PHASE_A_RECEIPT_UNAVAILABLE'));
      if (reviewAbortSignal?.aborted) return fixedFailure(reviewStopCode(reviewAbortSignal));
      if (parallelQuota && usableQuotaPoolState.isHalted()) return fixedFailure('AUDIT_INCOMPLETE');
      if (!validatedResult || validatedResult.status === 'failed') {
        emitSafeFailureDiagnostic(childResult, validatedResult, currentIndex);
      }
      if (validatedResult) {
        const transientProviderFailure = certifiedRoute && validatedResult.status === 'failed' &&
          isUnambiguousTransientProviderFailure(agyError);
        if (transientProviderFailure && (!recoveryProbe || parallelQuota) && attempt < attempts) {
          await new Promise(r => setTimeout(r, resolveRetryDelay({
            category: agyError.category, retryDelayMs, attempt,
          })));
          continue;
        }
        if (recoveryProbe && validatedResult.status !== 'success' && modelIndex < models.length - 1) {
          shouldFallback = true;
          break;
        }
        if (terminalFlowEnabled && validatedResult.status === 'failed' && modelIndex < models.length - 1) {
          shouldFallback = true;
          break;
        }
        return complete(validatedResult);
      }

      const errorMessage = childResult.error?.message ?? validationMessage ?? 'Antigravity host returned invalid output';
      const finishCandidateFailure = message => {
        const result = candidateFailure(message);
        // Only a locally observed final-candidate process timeout is eligible.
        // complete() deliberately replaces this object if the audit is incomplete.
        return complete(mode === REVIEW_MODE && modelIndex === models.length - 1 &&
          childResult.failureKind === 'timeout' && !rateLimited ? markReviewTimeout(result) : result);
      };
      if (rateLimited && usableQuotaPoolState) {
        if (modelIndex < models.length - 1) {
          shouldFallback = true;
          break;
        }
        return finishCandidateFailure(certifiedRoute ? 'REVIEW_EXECUTION_FAILED' : errorMessage);
      }
      if (recoveryProbe) {
        if (modelIndex < models.length - 1) {
          shouldFallback = true;
          break;
        }
        return finishCandidateFailure(certifiedRoute ? 'REVIEW_EXECUTION_FAILED' : errorMessage);
      }
      if (isFallbackError(errorMessage)) {
        attemptResult = 'model_reported_failure';
        if (modelIndex < models.length - 1) {
          shouldFallback = true;
          break;
        }
        return finishCandidateFailure(certifiedRoute ? 'MODEL_REPORTED_FAILURE' : errorMessage);
      }
      // All authorized candidates are attempted in advisory mode, with the
      // configured default last; authorization failures above still stop.
      if (terminalFlowEnabled && modelIndex < models.length - 1) {
        shouldFallback = true;
        break;
      }
      if (attempt < attempts && (rateLimited || isTransientError(errorMessage))) {
        await new Promise(r => setTimeout(r, resolveRetryDelay({
          category: rateLimited ? 'rate_limited' : agyError?.category, retryDelayMs, attempt,
        })));
        continue;
      }
      if (rateLimited && modelIndex < models.length - 1) {
        shouldFallback = true;
        break;
      }
      return finishCandidateFailure(certifiedRoute ? 'REVIEW_EXECUTION_FAILED' : errorMessage);
      } finally {
        if (parallelQuota && !retainAdmission) usableQuotaPoolState.release(currentModel, quotaGate);
      }
    }
    if (shouldFallback) {
      allCandidatesRateLimited = allCandidatesRateLimited && candidateRateLimited;
      continue;
    }
  }
  const exhausted = failure(mode, certifiedRoute ? 'REVIEW_EXECUTION_FAILED' : 'Antigravity host failed without a response');
  return complete(allCandidatesRateLimited ? markRateLimitExhausted(exhausted) : exhausted);
}

export function runHost(options) {
  return runMode({ ...options, mode: REVIEW_MODE });
}

export function runThreadHost(options) {
  return runMode({ ...options, mode: THREAD_MODE });
}
