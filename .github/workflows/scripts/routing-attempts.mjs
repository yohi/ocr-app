import { readFileSync } from 'node:fs';
import { parseQuotaPoolConfig, MAX_POOL_TTL_MS, DEFAULT_MAX_RECOVERY_PROBES } from './review-quota-pools.mjs';
import { validatePinnedModelCertification } from './pinned-model-certification.mjs';
import { isReviewRuntimeAvailable } from './review-api-routes.mjs';
import { independentTerminalForRoute, isSafeTerminalModelId, terminalModelDenialReason } from './terminal-model-authorization.mjs';

const KEYS = ['schema_version', 'run_attempt_id', 'attempt_index', 'event', 'model', 'result', 'timestamp', 'duration_ms', 'host_status'];
const OPTIONAL_KEYS = ['batch_index', 'quota', 'quota_protocol', 'append_sequence'];
const SKIP_REASONS = ['pool_unavailable', 'probes_exhausted'];
const RESULTS = ['spawn_failed', 'timeout', 'transport_error', 'invalid_output', 'model_reported_failure', 'host_validated_success', 'host_skipped', 'other_failure'];
const RANK = { fast: 0, deep: 1 };
const invalid = () => { throw new Error('AUDIT_EVENT_INVALID'); };

export function validateAttemptEvent(event, runAttemptId, catalog, requireCertified = false, independentTerminal = null) {
  const optional = OPTIONAL_KEYS.filter(key => Object.hasOwn(event ?? {}, key));
  if (!event || Object.getPrototypeOf(event) !== Object.prototype || Reflect.ownKeys(event).length !== KEYS.length + optional.length
    || KEYS.some(key => !Object.hasOwn(event, key) || event[key] === undefined)
    || (Object.hasOwn(event, 'batch_index') && (!Number.isSafeInteger(event.batch_index)
      || event.batch_index < 1 || event.batch_index > 100))
    || (Object.hasOwn(event, 'quota_protocol') && (event.quota_protocol !== 'parallel-v1' || !Number.isSafeInteger(event.batch_index)
      || !Number.isSafeInteger(event.append_sequence) || event.append_sequence < 1))
    || (!Object.hasOwn(event, 'quota_protocol') && Object.hasOwn(event, 'append_sequence'))
    || event.schema_version !== '1' || event.run_attempt_id !== runAttemptId
    || typeof runAttemptId !== 'string' || !/^[a-f0-9]{32}$/.test(runAttemptId)
    || !['attempt_started', 'attempt_completed', 'candidate_skipped', 'host_completed'].includes(event.event)) invalid();
  if (typeof event.timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(event.timestamp)
    || !Number.isFinite(Date.parse(event.timestamp)) || new Date(event.timestamp).toISOString() !== event.timestamp) invalid();
  if (event.duration_ms !== null && (!Number.isSafeInteger(event.duration_ms) || event.duration_ms < 0)) invalid();
  validateQuotaEvent(event);
  if (event.event === 'host_completed') {
    if (event.attempt_index !== null || event.model !== null || event.result !== null
      || !['success', 'skipped', 'failed'].includes(event.host_status)) invalid();
  } else {
    if (event.host_status !== null || (event.event === 'candidate_skipped'
      ? event.attempt_index !== null
      : !Number.isSafeInteger(event.attempt_index) || event.attempt_index < 1)) invalid();
    if (typeof event.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(event.model)
      || (catalog && !catalog.models?.some(model => model.model_id === event.model
        && (!requireCertified || model.certification_status === 'certified'))
        && !(event.model === independentTerminal && isSafeTerminalModelId(independentTerminal)))) throw new Error('AUDIT_MODEL_NOT_CERTIFIED');
    if (event.event === 'candidate_skipped') {
      if (!SKIP_REASONS.includes(event.result) || event.duration_ms !== null) invalid();
    } else if (event.event === 'attempt_started' ? event.result !== null || event.duration_ms !== null : !RESULTS.includes(event.result)) invalid();
  }
  return event;
}

// Quota evidence is local, structured Host evidence, not a child log or an
// additional execution authorization. Preserve the existing event shape when
// quota control did not participate.
function validateQuotaEvent(event) {
  if (!Object.hasOwn(event, 'quota')) {
    if (event.event === 'candidate_skipped' || (event.quota_protocol === 'parallel-v1' && event.event === 'attempt_started')) invalid();
    return;
  }
  const q = event.quota;
  const keys = ['kind', 'marks', 'expires_at_ms', 'expires_in_ms', 'evaluated_at_ms', 'recovery_probe'];
  if (event.event === 'attempt_started' && event.quota_protocol === 'parallel-v1') {
    if (!q || Object.getPrototypeOf(q) !== Object.prototype || Reflect.ownKeys(q).length !== keys.length ||
        keys.some(key => !Object.hasOwn(q, key)) || q.kind !== 'admitted' ||
        !Number.isSafeInteger(q.evaluated_at_ms) || q.evaluated_at_ms <= 0 || q.evaluated_at_ms > Date.parse(event.timestamp) ||
        typeof q.recovery_probe !== 'boolean') invalid();
    if (!q.recovery_probe) {
      if (q.marks !== 0 || q.expires_at_ms !== null || q.expires_in_ms !== null) invalid();
    } else if (!Number.isSafeInteger(q.marks) || q.marks < 1 || q.marks > 9999 ||
        !Number.isSafeInteger(q.expires_at_ms) || q.expires_at_ms <= 0 ||
        q.expires_in_ms !== 0 || q.evaluated_at_ms < q.expires_at_ms) invalid();
    return;
  }
  if (!q || Object.getPrototypeOf(q) !== Object.prototype ||
      Reflect.ownKeys(q).length !== keys.length || keys.some(key => !Object.hasOwn(q, key)) ||
      !Number.isSafeInteger(q.marks) || q.marks < 1 || q.marks > 9999 ||
      !Number.isSafeInteger(q.expires_at_ms) || q.expires_at_ms <= 0 ||
      !Number.isSafeInteger(q.expires_in_ms) || q.expires_in_ms < 0 ||
      q.expires_in_ms > MAX_POOL_TTL_MS ||
      !Number.isSafeInteger(q.evaluated_at_ms) || q.evaluated_at_ms <= 0 ||
      Math.max(0, q.expires_at_ms - q.evaluated_at_ms) !== q.expires_in_ms ||
      q.evaluated_at_ms > Date.parse(event.timestamp) ||
      typeof q.recovery_probe !== 'boolean') invalid();
  if (event.event === 'candidate_skipped') {
    if (q.kind !== 'skipped' || q.recovery_probe ||
        (event.result === 'pool_unavailable' ? q.expires_in_ms <= 0 : q.expires_in_ms !== 0)) invalid();
  } else if (event.event === 'attempt_completed') {
    if (q.kind === 'marked') {
      if (q.expires_in_ms <= 0 || ['host_validated_success', 'host_skipped', 'spawn_failed'].includes(event.result)) invalid();
    } else if (q.kind !== 'probe_consumed' || !q.recovery_probe || q.expires_in_ms !== 0 ||
        q.evaluated_at_ms < q.expires_at_ms) invalid();
  } else invalid();
}

function readTrustedQuotaConfig() {
  try {
    return parseQuotaPoolConfig(JSON.parse(readFileSync(
      new URL('../config/review-model-quota-pools.json', import.meta.url), 'utf8',
    )));
  } catch {
    // Same safe model-specific, default-budget fallback as the workflow.
    return { modelPools: new Map(), maxRecoveryProbes: DEFAULT_MAX_RECOVERY_PROBES };
  }
}

// The Host has already evaluated the quota gate. Verify that every skip is
// backed by a preceding, uncleared rate-limit mark in the same trusted pool,
// including the bounded recovery probe for an expired mark.
// Select the protocol from the trusted execution condition, not the journal.
export function assertAuditProtocol(attempts, expectedConcurrency) {
  if (!Array.isArray(attempts) || ![1, 2, 3].includes(expectedConcurrency)) invalid();
  for (const [index, event] of attempts.entries()) {
    if (!event || typeof event !== 'object') invalid();
    if (expectedConcurrency === 1) {
      if (Object.hasOwn(event, 'quota_protocol') || Object.hasOwn(event, 'append_sequence')) invalid();
    } else if (event.quota_protocol !== 'parallel-v1' || event.append_sequence !== index + 1 ||
      (event.event === 'attempt_started' && event.quota?.kind !== 'admitted')) invalid();
  }
}

export function validateQuotaHistory(attempts, trustedQuotaConfig = readTrustedQuotaConfig(), expectedConcurrency = 1) {
  assertAuditProtocol(attempts, expectedConcurrency);
  if (expectedConcurrency > 1) return validateParallelQuotaHistory(attempts, trustedQuotaConfig, expectedConcurrency);
  if (!attempts.some(event => Object.hasOwn(event, 'quota'))) return false;
  const { modelPools, maxRecoveryProbes } = trustedQuotaConfig;
  const poolFor = model => modelPools.get(model) ?? `model:${model}`;
  const marks = new Map();
  const consumedProbes = new Set();
  const lastEvaluation = new Map();
  let previousBatch = 0;
  for (const event of attempts) {
    const batch = event.batch_index ?? 1;
    if (batch < previousBatch) invalid();
    previousBatch = batch;
    if (!['attempt_completed', 'candidate_skipped'].includes(event.event)) continue;
    const pool = poolFor(event.model);
    const q = event.quota;
    if (q) {
      const priorEvaluation = lastEvaluation.get(pool);
      if (priorEvaluation && (q.evaluated_at_ms < priorEvaluation.evaluatedAt ||
          (batch > priorEvaluation.batch && q.evaluated_at_ms <= priorEvaluation.evaluatedAt))) invalid();
      lastEvaluation.set(pool, { batch, evaluatedAt: q.evaluated_at_ms });
    }
    const previous = marks.get(pool);
    const matchesMark = () => previous && previous.marks === q.marks &&
      previous.expires_at_ms === q.expires_at_ms;
    if (event.event === 'candidate_skipped') {
      if (!matchesMark()) invalid();
      if (event.result === 'pool_unavailable') {
        if (q.evaluated_at_ms < previous.observedAt || q.evaluated_at_ms >= q.expires_at_ms) invalid();
      } else if (maxRecoveryProbes > 0 && !consumedProbes.has(pool)) invalid();
      continue;
    }
    if (previous && event.result !== 'spawn_failed' &&
        q?.kind !== 'probe_consumed' && !(q?.kind === 'marked' && q.recovery_probe)) invalid();
    if (q?.kind === 'marked') {
      const observedAt = q.evaluated_at_ms;
      if (q.marks !== Math.min(9999, (previous?.marks ?? 0) + 1)) invalid();
      if (q.recovery_probe) {
        if (!previous || observedAt < previous.expires_at_ms || consumedProbes.has(pool)) invalid();
        consumedProbes.add(pool);
      } else if (previous) invalid();
      marks.set(pool, { marks: q.marks, expires_at_ms: q.expires_at_ms, observedAt });
    } else if (q?.kind === 'probe_consumed') {
      if (!matchesMark() || consumedProbes.has(pool)) invalid();
      consumedProbes.add(pool);
    }
    if (event.result === 'host_validated_success') marks.delete(pool);
  }
  return true;
}


/** Replay the actual append order, not a batch-sorted approximation. */
export function validateParallelQuotaHistory(attempts, trustedQuotaConfig, expectedConcurrency) {
  if (![2, 3].includes(expectedConcurrency)) invalid();
  assertAuditProtocol(attempts, expectedConcurrency);
  const { modelPools, maxRecoveryProbes } = trustedQuotaConfig;
  const states = new Map();
  const active = new Map();
  let priorTime = 0;
  const poolFor = model => modelPools.get(model) ?? `model:${model}`;
  for (const event of attempts) {
    validateAttemptEvent(event, event.run_attempt_id);
    const time = Date.parse(event.timestamp);
    if (event.quota_protocol !== 'parallel-v1' || time < priorTime) invalid();
    // Admission, skip and mark are observed synchronously with append. A
    // completion's probe_consumed proof intentionally refers to admission.
    if (event.quota && event.quota.kind !== 'probe_consumed' &&
        event.quota.evaluated_at_ms < priorTime) invalid();
    priorTime = time;
    if (event.event === 'host_completed') continue;
    const pool = poolFor(event.model);
    if (!states.has(pool)) states.set(pool, { mark: null, used: 0, warm: false, active: 0 });
    const s = states.get(pool);
    const key = `${event.batch_index}:${event.attempt_index}`;
    const q = event.quota;
    const matches = (mark, proof) => mark && proof && mark.marks === proof.marks && mark.expires_at_ms === proof.expires_at_ms;
    if (event.event === 'attempt_started') {
      if (!q || active.has(key) || active.size >= expectedConcurrency) invalid();
      if (q.recovery_probe) {
        if (!matches(s.mark, q) || q.evaluated_at_ms < s.mark.expires_at_ms ||
            s.active !== 0 || s.used >= maxRecoveryProbes) invalid();
        s.used++;
      } else if (s.mark || (!s.warm && s.active !== 0)) invalid();
      s.active++;
      active.set(key, { model: event.model, pool, admission: q });
    } else if (event.event === 'candidate_skipped') {
      if (!matches(s.mark, q) || q.evaluated_at_ms < s.mark.evaluated_at_ms) invalid();
      if (event.result === 'pool_unavailable') {
        if (q.evaluated_at_ms >= s.mark.expires_at_ms) invalid();
      } else if (s.active !== 0 || s.used < maxRecoveryProbes) invalid();
    } else {
      const started = active.get(key);
      if (!started || started.model !== event.model || started.pool !== pool) invalid();
      const admission = started.admission;
      if (q?.kind === 'marked') {
        if (q.recovery_probe !== admission.recovery_probe ||
            q.evaluated_at_ms < admission.evaluated_at_ms ||
            (s.mark && q.evaluated_at_ms < s.mark.evaluated_at_ms) ||
            q.marks !== Math.min(9999, (s.mark?.marks ?? 0) + 1)) invalid();
        s.mark = q;
        s.warm = false;
      } else if (admission.recovery_probe) {
        if (event.result === 'spawn_failed' && !q) s.used--;
        else if (q?.kind !== 'probe_consumed' || !matches(s.mark, q) ||
            q.evaluated_at_ms !== admission.evaluated_at_ms) invalid();
      } else if (q) invalid();
      if (event.result === 'host_validated_success') {
        if (admission.recovery_probe) s.mark = null;
        if (!s.mark) s.warm = true;
      }
      active.delete(key);
      s.active--;
    }
  }
  if (active.size !== 0) invalid();
  return true;
}

// Quota-enabled streams record every traversed candidate, whether attempted
// or skipped. Consecutive real attempts of one model remain valid retries.
function validateQuotaSequence(events, allowed, terminal, parallel = false) {
  const candidates = terminal ? [...allowed, terminal] : allowed;
  let position = -1;
  let last = null;
  for (const event of events) {
    if (!(last?.event === 'attempt_completed' && (event.event === 'attempt_completed' ||
        (parallel && event.event === 'candidate_skipped')) && candidates[position] === event.model)) position++;
    if (event.model !== candidates[position]) invalid();
    last = event;
  }
}

export function validateAttemptOrder(attempts, _binding, allowEmpty, _grouped = false) {
  if (!Array.isArray(attempts)) invalid();
  if (attempts.length === 0) {
    if (!allowEmpty) invalid();
    return { valid: true, completed: [], success: null };
  }
  if (!_grouped && attempts.some(event => Number.isSafeInteger(event?.batch_index))) {
    const groups = new Map();
    for (const event of attempts) {
      const key = Number.isSafeInteger(event?.batch_index) ? event.batch_index : 0;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(event);
    }
    const orders = [...groups.values()].map(group => validateAttemptOrder(group, _binding, allowEmpty, true));
    const successes = orders.filter(order => order.success);
    return {
      valid: true,
      completed: orders.flatMap(order => order.completed),
      success: successes[0]?.success ?? null,
    };
  }
  const completed = [];
  let active = null;
  let priorIndex = 0;
  let terminal = false;
  let success = null;
  const id = attempts[0]?.run_attempt_id;
  try {
    for (const event of attempts) {
      validateAttemptEvent(event, id);
      if (terminal || success) invalid();
      if (event.event === 'attempt_started') {
        if (active || event.attempt_index !== priorIndex + 1
          || completed.some(item => item.result === 'host_validated_success')) invalid();
        priorIndex = event.attempt_index;
        active = event;
      } else if (event.event === 'attempt_completed') {
        if (!active || active.attempt_index !== event.attempt_index || active.model !== event.model) invalid();
        completed.push(event);
        active = null;
      } else if (event.event === 'candidate_skipped') {
        if (active || completed.some(item => item.result === 'host_validated_success')) invalid();
      } else {
        if (active || (completed.length === 0 && event.host_status !== 'failed')) invalid();
        terminal = true;
        const successes = completed.filter(item => item.result === 'host_validated_success');
        if (successes.length > 1 || (event.host_status === 'success' && successes.length !== 1)) invalid();
        success = event.host_status === 'success' ? successes[0] : null;
      }
    }
    if (!terminal || active) invalid();
    return { valid: true, completed, success };
  } catch (cause) { throw Object.assign(new Error('AUDIT_EVENT_INVALID', { cause }), { reason: 'attempt_chain_invalid' }); }
}

export function validateRoutingAttempts({ attempts, selectedRoute, certifiedBundle, expectedConcurrency = 1,
  requirePinnedCertification = false }) {
  assertAuditProtocol(attempts, expectedConcurrency);
  const order = validateAttemptOrder(attempts, null, false);
  if (!selectedRoute || typeof selectedRoute.selected_model_id !== 'string' || !Array.isArray(selectedRoute.fallback_models)) invalid();
  const allowed = [selectedRoute.selected_model_id, ...selectedRoute.fallback_models];
  if (new Set(allowed).size !== allowed.length) invalid();
  const decisionTerminalAllowed = selectedRoute.effective_mode === 'off' && selectedRoute.decision_llm_enabled === true;
  const pinnedCertificationRequired = requirePinnedCertification || decisionTerminalAllowed;
  // The run-bound route is the single source for the final fallback; never infer it from the fast strategy.
  const terminal = decisionTerminalAllowed ? selectedRoute.terminal_model_id : null;
  if (decisionTerminalAllowed && (typeof terminal !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(terminal))) invalid();
  if (!decisionTerminalAllowed && selectedRoute.terminal_model_id != null) invalid();
  const groups = new Map();
  for (const event of attempts) {
    if (event?.batch_index !== undefined && (!Number.isSafeInteger(event.batch_index)
      || event.batch_index < 1 || event.batch_index > 100)) invalid();
    const batch = event?.batch_index ?? 1;
    if (!groups.has(batch)) groups.set(batch, []);
    groups.get(batch).push(event);
  }
  const indices = [...groups.keys()].sort((left, right) => left - right);
  if (indices.some((index, position) => index !== position + 1)) invalid();
  const batchOrders = [...groups.values()].map(group => validateAttemptOrder(group, null, false, true));
  const quotaEnabled = validateQuotaHistory(attempts, undefined, expectedConcurrency);
  const available = certifiedBundle?.evidence?.cli_available_models;
  const evidence = certifiedBundle?.evidence;
  const pinnedEvidence = {
    cliAvailableModels: evidence?.cliAvailableModels ?? evidence?.cli_available_models,
    index: evidence?.index,
    revokedRefs: evidence?.revokedRefs,
    inventorySha256: evidence?.inventorySha256,
    cliBinarySha256: evidence?.cliBinarySha256,
    readEvidence: evidence?.readEvidence,
  };
  const independent = independentTerminalForRoute(certifiedBundle?.terminalAuthorization, selectedRoute, evidence);
  if (independent && (allowed.includes(independent) || terminalModelDenialReason({ model: independent,
    catalog: certifiedBundle.catalog, evidence: pinnedEvidence }))) invalid();
  const required = selectedRoute.selected_strategy ?? selectedRoute.proposed_strategy;
  const strategyCeiling = selectedRoute.strategy_ceiling;
  if (strategyCeiling !== undefined) {
    if (!Object.hasOwn(RANK, strategyCeiling) || !Object.hasOwn(RANK, required) ||
        RANK[required] > RANK[strategyCeiling]) invalid();
  }
  const validateSequence = models => {
    let prior = 0;
    let inTerminal = false;
    const seenStandard = new Set();
    for (const model of models) {
      const index = allowed.indexOf(model);
      // The final default is permitted only after the normal fallback chain,
      // only in off+Decision mode. Independent terminals require the run-bound proof.
      if (!inTerminal && index < prior && decisionTerminalAllowed && model === terminal &&
          prior === allowed.length - 1 && seenStandard.size === allowed.length) inTerminal = true;
      if (!inTerminal && index === -1 && decisionTerminalAllowed && model === terminal &&
          prior === allowed.length - 1 && seenStandard.size === allowed.length) inTerminal = true;
      if (inTerminal ? model !== terminal : index < prior) invalid();
      if (!inTerminal) { prior = index; seenStandard.add(index); }
      const entry = certifiedBundle?.catalog?.models?.find(item => item.model_id === model);
      // A ceiling bounds every candidate, including certified and independent
      // Terminals, to the same catalog tier range the Host enforces.
      if (strategyCeiling !== undefined && certifiedBundle &&
          (!Object.hasOwn(RANK, entry?.capability_tier) ||
            RANK[entry.capability_tier] < RANK[required] ||
            RANK[entry.capability_tier] > RANK[strategyCeiling])) invalid();
      if (inTerminal && independent === model) continue;
      if (certifiedBundle && (!Array.isArray(available) || !isReviewRuntimeAvailable(model, available))) invalid();
      if ((!entry && certifiedBundle) ||
          (inTerminal && (!entry || entry.certification_status !== 'certified')) ||
          (!inTerminal && entry?.capability_tier && required && RANK[entry.capability_tier] < RANK[required])) invalid();
      if (inTerminal) {
        if (!validatePinnedModelCertification({ model: entry, evidence: pinnedEvidence })) invalid();
      }
    }
  };
  for (const group of groups.values()) {
    const candidates = group.filter(event => ['attempt_completed', 'candidate_skipped'].includes(event.event));
    if (quotaEnabled) validateQuotaSequence(candidates, allowed, terminal,
      expectedConcurrency > 1);
    // Skipped candidates satisfy traversal, never attempted/success model accounting.
    validateSequence(candidates.map(event => event.model));
  }
  const attemptedModels = batchOrders.flatMap(order => order.completed.map(event => event.model));
  if (pinnedCertificationRequired) {
    for (const modelId of new Set(attemptedModels)) {
      if (modelId === independent) continue;
      const matches = certifiedBundle?.catalog?.models?.filter(item => item.model_id === modelId) ?? [];
      if (matches.length !== 1 || !validatePinnedModelCertification({ model: matches[0], evidence: pinnedEvidence })) invalid();
    }
  }
  const successModels = [...new Set(batchOrders.map(order => order.success?.model).filter(Boolean))];
  const result = {
    attemptedModels,
    successModel: successModels.length === 1 ? successModels[0] : null,
  };
  // Additive, non-enumerable: legacy deep-equality contracts keep their shape.
  Object.defineProperty(result, 'successModels', { value: successModels, enumerable: false });
  Object.defineProperty(result, 'independentTerminal', { value: independent, enumerable: false });
  return result;
}

export function validateReauthorizedRoutingAttempts({ runBinding, reviewableFileCount, reviewStatus,
  attempts, selectedRoute, certifiedBundle, expectedConcurrency = 1 }) {
  const appliedRoute = runBinding?.mode === 'enforce'
    || (runBinding?.mode === 'off' && (runBinding.decisionLlmEnabled === true
      || runBinding.reviewModelRoutingEnabled === true));
  if (!appliedRoute) return null;
  if (!Array.isArray(attempts)) invalid();
  if (reviewableFileCount === 0) {
    if (attempts.length !== 0 || reviewStatus !== 'skipped') invalid();
    return { attemptedModels: [], successModel: null };
  }
  if (!Number.isSafeInteger(reviewableFileCount) || reviewableFileCount < 0 || attempts.length === 0) invalid();
  return validateRoutingAttempts({ attempts, selectedRoute, certifiedBundle, expectedConcurrency,
    requirePinnedCertification: runBinding.mode === 'off'
      && (runBinding.decisionLlmEnabled === true || runBinding.reviewModelRoutingEnabled === true) });
}
