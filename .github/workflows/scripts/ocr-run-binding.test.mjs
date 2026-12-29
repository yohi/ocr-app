import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRunBindingFromEnv,
  assertRunBindingValid,
  assertRunBindingEquals,
  assertSerializedRunBindingMatches,
  serializeReviewExecutionBinding,
  readReviewExecutionConcurrency,
} from './ocr-run-binding.mjs';

const sha = 'A'.repeat(40);
const env = (overrides = {}) => ({ GITHUB_RUN_ID: '9007199254740993', GITHUB_RUN_ATTEMPT: '2', COMMIT_SHA: sha, DECISION_ROUTING_MODE: 'shadow', ...overrides });

test('preserves the run id string and parses attempt once as number', () => {
  assert.deepEqual(createRunBindingFromEnv(env()), { workflowRunId: '9007199254740993', runAttempt: 2, headSha: sha.toLowerCase(), mode: 'shadow', decisionLlmEnabled: false, reviewModelRoutingEnabled: false });
});

test('defaults DECISION_LLM_ENABLED to false and accepts only explicit boolean strings', () => {
  assert.equal(createRunBindingFromEnv(env()).decisionLlmEnabled, false);
  assert.equal(createRunBindingFromEnv(env({ DECISION_LLM_ENABLED: '' })).decisionLlmEnabled, false);
  assert.equal(createRunBindingFromEnv(env({ DECISION_LLM_ENABLED: 'false' })).decisionLlmEnabled, false);
  assert.equal(createRunBindingFromEnv(env({ DECISION_LLM_ENABLED: 'true' })).decisionLlmEnabled, true);
  for (const value of ['TRUE', 'yes', '1', ' true ']) {
    assert.throws(() => createRunBindingFromEnv(env({ DECISION_LLM_ENABLED: value })), { code: 'RUN_BINDING_INVALID' });
  }
});

test('review model routing flag defaults off, accepts booleans, and rejects invalid values', () => {
  assert.equal(createRunBindingFromEnv(env()).reviewModelRoutingEnabled, false);
  assert.equal(createRunBindingFromEnv(env({ REVIEW_MODEL_ROUTING_ENABLED: '' })).reviewModelRoutingEnabled, false);
  assert.equal(createRunBindingFromEnv(env({ REVIEW_MODEL_ROUTING_ENABLED: 'false' })).reviewModelRoutingEnabled, false);
  assert.equal(createRunBindingFromEnv(env({ REVIEW_MODEL_ROUTING_ENABLED: 'true' })).reviewModelRoutingEnabled, true);
  for (const value of ['yes', '1', 'TRUE', 'enabled']) {
    assert.throws(() => createRunBindingFromEnv(env({ REVIEW_MODEL_ROUTING_ENABLED: value })), { code: 'RUN_BINDING_INVALID' });
  }
});

test('review model routing activation remains independent from the Decision LLM setting', () => {
  const deterministic = createRunBindingFromEnv(env({
    DECISION_ROUTING_MODE: 'off',
    DECISION_LLM_ENABLED: 'false',
    REVIEW_MODEL_ROUTING_ENABLED: 'true',
  }));
  assert.equal(deterministic.decisionLlmEnabled, false);
  assert.equal(deterministic.reviewModelRoutingEnabled, true);

  const legacyDecision = createRunBindingFromEnv(env({
    DECISION_ROUTING_MODE: 'off',
    DECISION_LLM_ENABLED: 'true',
    REVIEW_MODEL_ROUTING_ENABLED: 'false',
  }));
  assert.equal(legacyDecision.decisionLlmEnabled, true);
  assert.equal(legacyDecision.reviewModelRoutingEnabled, false);
});

test('complete bindings require an expected enabled Routing flag while partial records remain compatible', () => {
  const expected = createRunBindingFromEnv(env({
    DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'false', REVIEW_MODEL_ROUTING_ENABLED: 'true',
  }));
  const missing = { ...expected };
  delete missing.reviewModelRoutingEnabled;

  assert.throws(() => assertRunBindingEquals(expected, missing, true), { code: 'RUN_BINDING_MISMATCH' });
  assert.throws(() => assertRunBindingEquals(expected, { ...expected, reviewModelRoutingEnabled: false }, true),
    { code: 'RUN_BINDING_MISMATCH' });
  for (const malformed of [null, 'true', 1]) {
    assert.throws(() => assertRunBindingEquals(expected, { ...expected, reviewModelRoutingEnabled: malformed }, true),
      { code: 'RUN_BINDING_MISMATCH' });
  }
  assert.doesNotThrow(() => assertRunBindingEquals(expected, expected, true));
  assert.doesNotThrow(() => assertRunBindingEquals({ ...expected, reviewModelRoutingEnabled: false }, {
    ...expected, reviewModelRoutingEnabled: false,
  }, true));
  const bothFlags = createRunBindingFromEnv(env({
    DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true', REVIEW_MODEL_ROUTING_ENABLED: 'true',
  }));
  assert.doesNotThrow(() => assertRunBindingEquals(bothFlags, bothFlags, true));
  assert.doesNotThrow(() => assertRunBindingEquals(expected, missing));
  assert.doesNotThrow(() => assertSerializedRunBindingMatches(expected, {
    workflow_run_id: expected.workflowRunId, run_attempt: expected.runAttempt, head_sha: expected.headSha,
    effective_mode: expected.mode, decision_llm_enabled: false,
  }));
  const concurrencyRecord = JSON.parse(serializeReviewExecutionBinding(expected, 1));
  assert.equal(readReviewExecutionConcurrency(JSON.stringify(concurrencyRecord), expected), 1);
  for (const actualBinding of [missing, { ...expected, reviewModelRoutingEnabled: false },
    { ...expected, reviewModelRoutingEnabled: 'true' }]) {
    assert.throws(() => readReviewExecutionConcurrency(JSON.stringify({
      ...concurrencyRecord, binding: actualBinding,
    }), expected), error => ['RUN_BINDING_INVALID', 'RUN_BINDING_MISMATCH'].includes(error.code));
  }
});

test('accepts off mode only as a valid bound routing mode', () => {
  const binding = createRunBindingFromEnv(env({ DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true' }));
  assert.equal(binding.mode, 'off');
  assert.equal(binding.decisionLlmEnabled, true);
  assert.throws(() => createRunBindingFromEnv(env({ DECISION_ROUTING_MODE: 'unknown' })), { code: 'RUN_BINDING_INVALID' });
});

for (const value of ['0', '02', '+2', '2e1', '9007199254740992', ' 2', '2 ']) {
  test(`rejects invalid GITHUB_RUN_ATTEMPT ${JSON.stringify(value)}`, () => {
    assert.throws(() => createRunBindingFromEnv(env({ GITHUB_RUN_ATTEMPT: value })), { code: 'RUN_BINDING_INVALID' });
  });
}

for (const key of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'COMMIT_SHA', 'DECISION_ROUTING_MODE']) {
  test(`rejects missing ${key}`, () => {
    const values = env();
    delete values[key];
    assert.throws(() => createRunBindingFromEnv(values), { code: 'RUN_BINDING_INVALID' });
  });
}

test('rejects noncanonical run IDs', () => {
  for (const value of ['0', '02', '+2', '2e1', ' '.repeat(1) + '2', '1'.repeat(33)]) {
    assert.throws(() => createRunBindingFromEnv(env({ GITHUB_RUN_ID: value })), { code: 'RUN_BINDING_INVALID' });
  }
});

test('rejects mismatched serialized numeric types without coercion', () => {
  const binding = createRunBindingFromEnv(env());
  assert.throws(() => assertSerializedRunBindingMatches(binding, { workflow_run_id: 123, run_attempt: 2, head_sha: binding.headSha, effective_mode: binding.mode }), { code: 'RUN_BINDING_MISMATCH' });
  assert.throws(() => assertSerializedRunBindingMatches(binding, { workflow_run_id: binding.workflowRunId, run_attempt: '2', head_sha: binding.headSha, effective_mode: binding.mode }), { code: 'RUN_BINDING_MISMATCH' });
});

test('accepts serialized grant fields without mode but validates mode when present', () => {
  const binding = createRunBindingFromEnv(env());
  const record = { workflow_run_id: binding.workflowRunId, run_attempt: binding.runAttempt, head_sha: binding.headSha,
    decision_llm_enabled: binding.decisionLlmEnabled };
  assert.doesNotThrow(() => assertSerializedRunBindingMatches(binding, record));
  assert.throws(() => assertSerializedRunBindingMatches(binding, { ...record, effective_mode: 'enforce' }), { code: 'RUN_BINDING_MISMATCH' });
  assert.throws(() => assertSerializedRunBindingMatches(binding, { ...record, decision_llm_enabled: true }), { code: 'RUN_BINDING_MISMATCH' });
});

test('requires the decision LLM flag in serialized bindings when the run opted in', () => {
  const optedIn = createRunBindingFromEnv(env({ DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true' }));
  const record = { workflow_run_id: optedIn.workflowRunId, run_attempt: optedIn.runAttempt, head_sha: optedIn.headSha };
  assert.throws(() => assertSerializedRunBindingMatches(optedIn, record), { code: 'RUN_BINDING_MISMATCH' });
  assert.doesNotThrow(() => assertSerializedRunBindingMatches(optedIn, { ...record,
    effective_mode: 'off', decision_llm_enabled: true }));
});

test('rejects differences in each run binding field', () => {
  const binding = createRunBindingFromEnv(env());
  for (const difference of [{ headSha: 'b'.repeat(40) }, { mode: 'enforce' }, { workflowRunId: '9' }, { runAttempt: 1 }, { runAttempt: '2' }, { decisionLlmEnabled: true }, { reviewModelRoutingEnabled: true }]) {
    assert.throws(() => assertRunBindingEquals(binding, { ...binding, ...difference }), { code: 'RUN_BINDING_MISMATCH' });
  }
});

test('rejects empty and incomplete bindings', () => {
  assert.throws(() => assertRunBindingEquals({}, {}), { code: 'RUN_BINDING_INVALID' });
  assert.throws(() => assertSerializedRunBindingMatches({}, {}), { code: 'RUN_BINDING_INVALID' });
  const binding = createRunBindingFromEnv(env());
  assert.throws(() => assertRunBindingEquals(binding, { ...binding, runAttempt: '2' }), { code: 'RUN_BINDING_MISMATCH' });
  assert.throws(() => assertSerializedRunBindingMatches(binding, { workflow_run_id: binding.workflowRunId, head_sha: binding.headSha }), { code: 'RUN_BINDING_MISMATCH' });
});

test('rejects run bindings with extra own keys or a non-plain prototype', () => {
  const binding = createRunBindingFromEnv(env());
  assert.throws(() => assertRunBindingValid({ ...binding, extra: true }), { code: 'RUN_BINDING_INVALID' });
  assert.throws(() => assertRunBindingValid(Object.assign(Object.create({ inherited: true }), binding)), { code: 'RUN_BINDING_INVALID' });
  assert.throws(() => assertRunBindingValid(Object.assign(Object.create(null), binding)), { code: 'RUN_BINDING_INVALID' });
});
