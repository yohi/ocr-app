const RUN_BINDING_INVALID = 'RUN_BINDING_INVALID';
const RUN_BINDING_MISMATCH = 'RUN_BINDING_MISMATCH';

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function canonicalDecimal(value, maxDigits = 32) {
  return typeof value === 'string' && value.length <= maxDigits && /^[1-9][0-9]*$/.test(value);
}

export function assertRunBindingValid(binding) {
  const keys = ['workflowRunId', 'runAttempt', 'headSha', 'mode'];
  const hasDecisionFlag = binding !== null && typeof binding === 'object' && Object.hasOwn(binding, 'decisionLlmEnabled');
  const hasRoutingFlag = binding !== null && typeof binding === 'object' && Object.hasOwn(binding, 'reviewModelRoutingEnabled');
  const allowedKeys = [...keys, ...(hasDecisionFlag ? ['decisionLlmEnabled'] : []), ...(hasRoutingFlag ? ['reviewModelRoutingEnabled'] : [])];
  if (!binding || typeof binding !== 'object' || Array.isArray(binding) || Object.getPrototypeOf(binding) !== Object.prototype || Reflect.ownKeys(binding).length !== allowedKeys.length || Reflect.ownKeys(binding).some(key => typeof key !== 'string' || !allowedKeys.includes(key)) || typeof binding.workflowRunId !== 'string' || !canonicalDecimal(binding.workflowRunId) || !Number.isSafeInteger(binding.runAttempt) || binding.runAttempt < 1 || typeof binding.headSha !== 'string' || !/^[0-9a-f]{40}$/.test(binding.headSha) || !['off', 'shadow', 'enforce'].includes(binding.mode) || (hasDecisionFlag && typeof binding.decisionLlmEnabled !== 'boolean') || (hasRoutingFlag && typeof binding.reviewModelRoutingEnabled !== 'boolean')) fail(RUN_BINDING_INVALID);
}

export function createRunBindingFromEnv(env) {
  const workflowRunId = env?.GITHUB_RUN_ID;
  const attempt = env?.GITHUB_RUN_ATTEMPT;
  const headSha = env?.COMMIT_SHA;
  const mode = env?.DECISION_ROUTING_MODE;
  const decisionLlmEnabled = env?.DECISION_LLM_ENABLED || 'false';
  const reviewModelRoutingEnabled = env?.REVIEW_MODEL_ROUTING_ENABLED || 'false';
  if (!canonicalDecimal(workflowRunId) || !canonicalDecimal(attempt) || !/^[0-9a-f]{40}$/i.test(headSha ?? '') || !['off', 'shadow', 'enforce'].includes(mode) || !['true', 'false'].includes(decisionLlmEnabled) || !['true', 'false'].includes(reviewModelRoutingEnabled)) fail(RUN_BINDING_INVALID);
  const runAttempt = Number(attempt);
  if (!Number.isSafeInteger(runAttempt) || runAttempt < 1) fail(RUN_BINDING_INVALID);
  return { workflowRunId, runAttempt, headSha: headSha.toLowerCase(), mode, decisionLlmEnabled: decisionLlmEnabled === 'true',
    reviewModelRoutingEnabled: reviewModelRoutingEnabled === 'true' };
}

export function assertRunBindingEquals(expected, actual, requireRoutingFlag = false) {
  assertRunBindingValid(expected);
  const expectedDecisionFlag = expected.decisionLlmEnabled ?? false;
  const actualDecisionFlag = actual?.decisionLlmEnabled ?? false;
  const expectedRoutingFlag = expected.reviewModelRoutingEnabled ?? false;
  const actualRoutingFlag = actual?.reviewModelRoutingEnabled ?? false;
  if (!actual || typeof actual !== 'object' || typeof actual.workflowRunId !== 'string' || typeof actual.runAttempt !== 'number' || typeof actual.headSha !== 'string' || typeof actual.mode !== 'string' || (Object.hasOwn(actual, 'decisionLlmEnabled') && typeof actual.decisionLlmEnabled !== 'boolean') || (Object.hasOwn(actual, 'reviewModelRoutingEnabled') && typeof actual.reviewModelRoutingEnabled !== 'boolean') || expected.workflowRunId !== actual.workflowRunId || expected.runAttempt !== actual.runAttempt || expected.headSha !== actual.headSha || expected.mode !== actual.mode || expectedDecisionFlag !== actualDecisionFlag || (Object.hasOwn(actual, 'reviewModelRoutingEnabled') && expectedRoutingFlag !== actualRoutingFlag) || (requireRoutingFlag && expectedRoutingFlag && !Object.hasOwn(actual, 'reviewModelRoutingEnabled'))) fail(RUN_BINDING_MISMATCH);
}

export function assertSerializedRunBindingMatches(expected, record) {
  assertRunBindingValid(expected);
  const expectedDecisionFlag = expected.decisionLlmEnabled ?? false;
  const expectedRoutingFlag = expected.reviewModelRoutingEnabled ?? false;
  if (!record || typeof record !== 'object' || record.workflow_run_id !== expected.workflowRunId || record.run_attempt !== expected.runAttempt || record.head_sha !== expected.headSha || (Object.hasOwn(record, 'effective_mode') && record.effective_mode !== expected.mode) || (expectedDecisionFlag && !Object.hasOwn(record, 'decision_llm_enabled')) || (Object.hasOwn(record, 'decision_llm_enabled') && (typeof record.decision_llm_enabled !== 'boolean' || record.decision_llm_enabled !== expectedDecisionFlag)) || (Object.hasOwn(record, 'review_model_routing_enabled') && (typeof record.review_model_routing_enabled !== 'boolean' || record.review_model_routing_enabled !== expectedRoutingFlag))) fail(RUN_BINDING_MISMATCH);
}

// Host-produced control-plane evidence, never derived from attempt events.
export function assertReviewConcurrency(binding, concurrency) {
  assertRunBindingValid(binding);
  if (![1, 2, 3].includes(concurrency) ||
      (concurrency !== 1 && binding.mode !== 'enforce' &&
        !(binding.mode === 'off' && (binding.decisionLlmEnabled === true
          || binding.reviewModelRoutingEnabled === true)))) fail(RUN_BINDING_INVALID);
}

export function serializeReviewExecutionBinding(binding, effectiveConcurrency) {
  assertReviewConcurrency(binding, effectiveConcurrency);
  return JSON.stringify({ schema_version: '1', binding, effective_concurrency: effectiveConcurrency });
}

export function readReviewExecutionConcurrency(serialized, expectedBinding) {
  let record;
  try { record = JSON.parse(serialized); } catch { fail(RUN_BINDING_INVALID); }
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      Object.keys(record).length !== 3 || record.schema_version !== '1' ||
      !Object.hasOwn(record, 'binding') || !Object.hasOwn(record, 'effective_concurrency')) fail(RUN_BINDING_INVALID);
  assertReviewConcurrency(record.binding, record.effective_concurrency);
  assertRunBindingEquals(expectedBinding, record.binding, true);
  return record.effective_concurrency;
}
