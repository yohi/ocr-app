import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseAuditDiagnostic, parseHostDiagnostic, parseAgyErrorDiagnostic, publicFailureDiagnosticFromEnv,
  safeHostFailureCode, formatModelAttemptDiagnostic, parseModelAttemptDiagnostic,
  parseTerminalModelDiagnostic,
} from './ocr-public-failure.mjs';
import * as publicFailure from './ocr-public-failure.mjs';

test('preparation failure takes precedence over later host and audit consequences', () => {
  const detail = publicFailureDiagnosticFromEnv({
    PREPARE_FAILURE_CODE: 'REVIEW_CERTIFICATION_INVALID',
    PREPARE_FAILURE_STAGE: 'OTHER',
    HOST_FAILURE_CODE: 'REVIEW_EXECUTION_FAILED',
    HOST_DIAG_STAGE: 'payload_parse',
    HOST_DIAG_REASON: 'json_parse_failed',
    AUDIT_FAILURE_CODE: 'ENOENT',
    AUDIT_FAILURE_STAGE: 'LOAD_INPUTS',
  });
  assert.match(detail, /ルーティング準備/);
  assert.match(detail, /REVIEW_CERTIFICATION_INVALID/);
  assert.match(detail, /期限・整合性・承認状態/);
  assert.doesNotMatch(detail, /ENOENT|json_parse_failed/);
});

test('catalog configuration errors have fixed public guidance without exposing values', () => {
  const detail = publicFailureDiagnosticFromEnv({
    PREPARE_FAILURE_CODE: 'REVIEW_MODEL_CATALOG_INVALID',
    PREPARE_FAILURE_STAGE: 'OTHER',
  });
  assert.match(detail, /REVIEW_MODEL_CATALOG_INVALID/);
  assert.match(detail, /Repository VariablesとSHA-256/);
  assert.doesNotMatch(detail, /catalog JSON|sample-model/);
});

test('host diagnosis exposes stage, reason and bounded exit code without raw text', () => {
  const raw = 'ANTIGRAVITY_HOST_DIAGNOSTIC stage=process_exit reason=nonzero_exit output_format=unknown exit_code=17 attempt=2';
  const parsed = parseHostDiagnostic(raw);
  assert.deepEqual(parsed, { stage: 'process_exit', reason: 'nonzero_exit',
    outputFormat: 'unknown', exitCode: '17', attempt: '2' });
  const detail = publicFailureDiagnosticFromEnv({
    HOST_FAILURE_CODE: 'REVIEW_EXECUTION_FAILED',
    HOST_DIAG_STAGE: parsed.stage, HOST_DIAG_REASON: parsed.reason,
    HOST_DIAG_FORMAT: parsed.outputFormat, HOST_DIAG_EXIT: parsed.exitCode,
    HOST_DIAG_ATTEMPT: parsed.attempt,
  });
  assert.match(detail, /CLIプロセス異常終了/);
  assert.match(detail, /終了コードが0ではありません/);
  assert.match(detail, /終了コード:.*17/);
  assert.match(detail, /\*\*記録された試行:\*\* 2/);
});

test('host JSON parsing failure is distinguishable from credentials or API key failures', () => {
  const parsed = parseHostDiagnostic(
    'ANTIGRAVITY_HOST_DIAGNOSTIC stage=payload_parse reason=json_parse_failed output_format=json_like exit_code=na attempt=1',
  );
  assert.equal(parsed?.stage, 'payload_parse');
  const detail = publicFailureDiagnosticFromEnv({
    HOST_FAILURE_CODE: 'REVIEW_EXECUTION_FAILED', HOST_DIAG_STAGE: parsed.stage,
    HOST_DIAG_REASON: parsed.reason, HOST_DIAG_FORMAT: parsed.outputFormat, HOST_DIAG_EXIT: parsed.exitCode,
  });
  assert.match(detail, /CLI出力の解析/);
  assert.match(detail, /有効なJSONを取得できません/);
  assert.doesNotMatch(detail, /APIキーが不正|OAuthの期限切れ/);
});

test('audit follow-on failure is reported only when no earlier cause was recorded', () => {
  const parsed = parseAuditDiagnostic('ROUTING_AUDIT_DIAGNOSTIC code=ENOENT stage=LOAD_INPUTS reason=OTHER');
  assert.deepEqual(parsed, { code: 'ENOENT', stage: 'LOAD_INPUTS' });
  const detail = publicFailureDiagnosticFromEnv({
    AUDIT_FAILURE_CODE: parsed.code, AUDIT_FAILURE_STAGE: parsed.stage,
  });
  assert.match(detail, /ルーティング監査/);
  assert.match(detail, /ENOENT/);
  assert.match(detail, /前のステップの失敗/);
});

test('diagnostic parsers reject secret-bearing or malformed messages', () => {
  const injection = 'Bearer ghp_SUPER_SECRET\nMarkdown <img src=x onerror=alert(1)>';
  const invalid = [
    `ANTIGRAVITY_HOST_DIAGNOSTIC stage=payload_parse reason=${injection} output_format=empty exit_code=na attempt=1`,
    'ANTIGRAVITY_HOST_DIAGNOSTIC stage=process_exit reason=nonzero_exit output_format=unknown exit_code=999 attempt=1',
    'ANTIGRAVITY_HOST_DIAGNOSTIC stage=evil reason=host_error output_format=unknown exit_code=na attempt=1',
    'ANTIGRAVITY_HOST_DIAGNOSTIC stage=timeout reason=timeout output_format=unknown exit_code=na attempt=0',
  ];
  for (const line of invalid) assert.equal(parseHostDiagnostic(line), null);
  assert.equal(parseAuditDiagnostic(`ROUTING_AUDIT_DIAGNOSTIC code=${injection} stage=LOAD_INPUTS reason=OTHER`), null);

  const detail = publicFailureDiagnosticFromEnv({
    PREPARE_FAILURE_CODE: injection, PREPARE_FAILURE_STAGE: injection,
    HOST_FAILURE_CODE: injection, HOST_DIAG_STAGE: injection, HOST_DIAG_REASON: injection,
    AUDIT_FAILURE_CODE: injection, AUDIT_FAILURE_STAGE: injection,
  });
  assert.equal(detail, null);
  assert.equal(safeHostFailureCode(injection), 'REVIEW_EXECUTION_FAILED');
});

test('terminal model diagnostic accepts only fixed skip reasons', () => {
  const line = 'OCR_TERMINAL_MODEL_SKIPPED reason=not_approved';
  assert.deepEqual(parseTerminalModelDiagnostic(line), { status: 'skipped', reason: 'not_approved' });
  for (const reason of ['revoked', 'invalid_model', 'unavailable', 'authority_unavailable', 'configuration_mismatch', 'authorization_evidence_unavailable', 'owner_configuration_missing', 'strategy_ceiling']) {
    assert.deepEqual(parseTerminalModelDiagnostic('OCR_TERMINAL_MODEL_SKIPPED reason=' + reason), { status: 'skipped', reason });
  }
  for (const invalid of [
    `${line} model=attacker-controlled`,
    line.replace('not_approved', 'unexpected_reason'),
    'OCR_TERMINAL_MODEL_SKIPPED reason=not_approved\nBearer ghp_SECRET',
  ]) {
    assert.equal(parseTerminalModelDiagnostic(invalid), null);
  }
});

test('fixed code and stage allowlists cannot publish arbitrary text', () => {
  const secret = 'Bearer ghp_SECRET_VALUE';
  const detail = publicFailureDiagnosticFromEnv({
    HOST_FAILURE_CODE: 'MODEL_REPORTED_FAILURE',
    HOST_DIAG_STAGE: 'spawn',
    HOST_DIAG_REASON: 'spawn_failed',
    HOST_DIAG_FORMAT: 'unknown',
    HOST_DIAG_MODEL: secret,
    HOST_DIAG_BATCH: secret,
    HOST_DIAG_BATCH_COUNT: secret,
    HOST_DIAG_EXIT: secret,
    HOST_DIAG_ATTEMPT: '<script>doBadThing()</script>',
  });
  assert.match(detail, /MODEL_REPORTED_FAILURE/);
  assert.match(detail, /CLIを起動できませんでした/);
  assert.doesNotMatch(detail, /Bearer|SECRET_VALUE|script/);
  assert.equal(safeHostFailureCode('RUN_BINDING_MISMATCH'), 'RUN_BINDING_MISMATCH');
  assert.equal(publicFailureDiagnosticFromEnv({}), null);
});

test('allows fixed AGY_ERROR diagnostics to name rate limit without leaking raw stderr', () => {
  const line = 'AGY_ERROR_DIAGNOSTIC category=rate_limited status=RESOURCE_EXHAUSTED error_code=429 code_kind=http retryable=true attempt=3';
  const parsed = parseAgyErrorDiagnostic(line);
  assert.equal(parsed?.category, 'rate_limited');
  const detail = publicFailureDiagnosticFromEnv({
    HOST_FAILURE_CODE: 'MODEL_REPORTED_FAILURE',
    HOST_DIAG_STAGE: 'process_exit', HOST_DIAG_REASON: 'nonzero_exit',
    HOST_DIAG_ATTEMPT: '3',
    HOST_DIAG_MODEL: 'cert-primary',
    HOST_DIAG_BATCH: '2',
    HOST_DIAG_BATCH_COUNT: '1',
    HOST_AGY_DIAGNOSTIC: line,
  });
  assert.match(detail, /cert-primary/);
  assert.match(detail, /失敗Batch:\*\* 2/);
  assert.match(detail, /失敗Batch数:\*\* 1/);
  assert.match(detail, /レート制限または利用枠の上限/);
  assert.match(detail, /429/);
  assert.match(detail, /retryable=trueでも直ちに回復するとは限りません/);
  assert.doesNotMatch(detail, /ghp_PRIVATE|raw stderr/);
  assert.equal(parseAgyErrorDiagnostic(line + ' Bearer ghp_PRIVATE'), null);
  assert.equal(parseAgyErrorDiagnostic(line.replace('error_code=429', 'error_code=999')), null);
});

test('public host diagnosis ignores an earlier candidate provider error from another attempt', () => {
  const detail = publicFailureDiagnosticFromEnv({
    HOST_FAILURE_CODE: 'REVIEW_EXECUTION_FAILED',
    HOST_DIAG_STAGE: 'model_result',
    HOST_DIAG_REASON: 'failed_status',
    HOST_DIAG_FORMAT: 'parsed_json',
    HOST_DIAG_ATTEMPT: '2',
    HOST_DIAG_MODEL: 'gemini-4-hydrogen-high',
    HOST_AGY_DIAGNOSTIC:
      'AGY_ERROR_DIAGNOSTIC category=rate_limited status=RESOURCE_EXHAUSTED error_code=429 code_kind=http retryable=true attempt=1',
  });
  assert.match(detail, /gemini-4-hydrogen-high/);
  assert.match(detail, /試行.*2/);
  assert.match(detail, /原因不明のfailed_status/);
  assert.doesNotMatch(detail, /レート制限|RESOURCE_EXHAUSTED|429/);
});

test('host failure diagnostic collector binds model and provider error to the same Host attempt', () => {
  const collector = publicFailure.createHostFailureDiagnosticCollector();
  collector.observe('OCR_MODEL_ATTEMPT model=claude-opus-5-5-high attempt=1 phase=start');
  collector.observe('ANTIGRAVITY_HOST_DIAGNOSTIC stage=process_exit reason=nonzero_exit output_format=unknown exit_code=3 attempt=1');
  collector.observe('AGY_ERROR_DIAGNOSTIC category=rate_limited status=RESOURCE_EXHAUSTED error_code=429 code_kind=http retryable=true attempt=1');
  collector.observe('OCR_MODEL_ATTEMPT model=gemini-4-hydrogen-high attempt=2 phase=start');
  collector.observe('ANTIGRAVITY_HOST_DIAGNOSTIC stage=model_result reason=failed_status output_format=parsed_json exit_code=na attempt=2');
  assert.deepEqual(collector.latest(), {
    stage: 'model_result',
    reason: 'failed_status',
    outputFormat: 'parsed_json',
    exitCode: 'na',
    attempt: '2',
    model: 'gemini-4-hydrogen-high',
    providerDiagnostic: null,
  });
});

test('representative failed Batch diagnostic is deterministic and excludes successful Batch errors', () => {
  const selected = publicFailure.selectRepresentativeBatchFailure([
    { batchIndex: 3, status: 'failed', diagnostic: { model: 'gemini-4-hydrogen-high' } },
    { batchIndex: 1, status: 'success', diagnostic: { model: 'claude-opus-5-5-high' } },
    { batchIndex: 2, status: 'failed', diagnostic: { model: 'gemini-4-hydrogen-high' } },
  ]);
  assert.equal(selected.failedBatchCount, 2);
  assert.deepEqual(selected.representative, {
    batchIndex: 2,
    status: 'failed',
    diagnostic: { model: 'gemini-4-hydrogen-high' },
  });
});

test('truncated model input is classified as REVIEW_INPUT_INCOMPLETE without publishing raw text', () => {
  const message = 'Review failed due to incomplete input: the supplied <ocr_review_context> was truncated (<truncated 78180 bytes>), cutting off scripts/ops-deployment-workflow.mjs mid-diff.';
  assert.equal(safeHostFailureCode(message), 'REVIEW_INPUT_INCOMPLETE');
  assert.equal(safeHostFailureCode('x'.repeat(2001) + '<truncated 10 bytes>'), 'REVIEW_EXECUTION_FAILED');
  assert.equal(safeHostFailureCode('truncated'), 'REVIEW_EXECUTION_FAILED');
});

test('input truncation diagnosis does not recommend quota recovery for a side-effect 429', () => {
  const line = 'AGY_ERROR_DIAGNOSTIC category=rate_limited status=RESOURCE_EXHAUSTED error_code=429 code_kind=http retryable=true attempt=3';
  const detail = publicFailureDiagnosticFromEnv({
    HOST_FAILURE_CODE: 'REVIEW_INPUT_INCOMPLETE',
    HOST_DIAG_STAGE: 'model_result', HOST_DIAG_REASON: 'failed_status',
    HOST_DIAG_ATTEMPT: '3',
    HOST_AGY_DIAGNOSTIC: line,
  });
  assert.match(detail, /REVIEW_INPUT_INCOMPLETE/);
  assert.match(detail, /入力サイズ/);
  assert.match(detail, /レート制限または利用枠の上限/);
  assert.doesNotMatch(detail, /利用枠の回復を確認してください/);
});

test('model attempt diagnostic round-trips a pinned model id and bounded attempt', () => {
  const line = formatModelAttemptDiagnostic({
    model: 'gemini-4-hydrogen-high',
    attempt: 3,
    trustedModelIds: ['gemini-4-hydrogen-high'],
  });
  assert.equal(line, 'OCR_MODEL_ATTEMPT model=gemini-4-hydrogen-high attempt=3 phase=start');
  assert.deepEqual(parseModelAttemptDiagnostic(line),
    { model: 'gemini-4-hydrogen-high', attempt: '3', phase: 'start' });
});

test('model attempt diagnostic bounds ids and attempts and rejects hostile lines', () => {
  assert.equal(formatModelAttemptDiagnostic({
    model: 'Bearer ghp_SECRET\nfoo', attempt: 1, trustedModelIds: ['Bearer ghp_SECRET\nfoo'],
  }),
    'OCR_MODEL_ATTEMPT model=unavailable attempt=1 phase=start');
  assert.equal(formatModelAttemptDiagnostic({ model: 'valid-id', attempt: 10000, trustedModelIds: ['valid-id'] }),
    'OCR_MODEL_ATTEMPT model=valid-id attempt=1 phase=start');
  const invalid = [
    'OCR_MODEL_ATTEMPT model=valid-id attempt=1 phase=other',
    'OCR_MODEL_ATTEMPT model=valid-id attempt=0 phase=start',
    'OCR_MODEL_ATTEMPT model=valid-id attempt=10000 phase=start',
    'OCR_MODEL_ATTEMPT model=Bearer ghp_SECRET attempt=1 phase=start',
    'OCR_MODEL_ATTEMPT model=valid-id attempt=1 phase=start\ninjected',
  ];
  for (const line of invalid) assert.equal(parseModelAttemptDiagnostic(line), null);
});

test('model attempt diagnostic only publishes IDs from a trusted inventory', () => {
  for (const model of [
    'unlisted-but-valid-model',
    'ghp_dummy_secret_token_1234567890',
    'github_pat_dummy_secret_token_1234567890',
    'sk-dummy_secret_token_1234567890',
  ]) {
    assert.equal(formatModelAttemptDiagnostic({
      model, attempt: 2, trustedModelIds: ['known-model'],
    }), 'OCR_MODEL_ATTEMPT model=unavailable attempt=2 phase=start');
  }
});

test('model attempt diagnostic redacts credential-shaped IDs even when they are catalog-listed', () => {
  for (const model of [
    'AKIA1234567890123456',
    'AKIA1234567890123456.',
    'ASIA1234567890123456',
    'ASIA1234567890123456_suffix',
    'prefix_AKIA1234567890123456',
    'AIza0123456789abcdefghijklmnopqrstuvwxyzABC',
    'xoxb-1234567890-1234567890',
    'ghp_dummy_secret_token_1234567890',
    'github_pat_dummy_secret_token_1234567890',
    'sk-dummy_secret_token_1234567890',
    'oauth-secret-value',
    'ya29.secret-value',
    '1//secret-value',
  ]) {
    assert.equal(formatModelAttemptDiagnostic({
      model, attempt: 2, trustedModelIds: [model],
    }), 'OCR_MODEL_ATTEMPT model=unavailable attempt=2 phase=start', model);
  }
});

test('model attempt diagnostics preserve model IDs with ordinary sk-hyphen substrings', () => {
  for (const model of [
    'task-processor-execution-model',
    'disk-cache-execution-model',
  ]) {
    assert.equal(formatModelAttemptDiagnostic({
      model, attempt: 2, trustedModelIds: [model],
    }), `OCR_MODEL_ATTEMPT model=${model} attempt=2 phase=start`);
  }
});

test('formats OCR review failure summary from fixed facts only', () => {
  assert.equal(typeof publicFailure.formatOcrReviewFailureSummary, 'function');
  const format = publicFailure.formatOcrReviewFailureSummary;

  assert.equal(format({
    status: 'failed',
    rateLimitExhausted: true,
    rateLimitBatchStopped: true,
    terminalModelSkipped: true,
    coverageIncomplete: true,
  }), 'OCR_REVIEW_FAILURE: レビュー実行に失敗しました。許可済み候補がすべてレート制限となり、後続バッチを停止しました。未承認の最終フォールバックはスキップされました。レビュー範囲は未完了です。');
  assert.equal(format({ status: 'failed' }), 'OCR_REVIEW_FAILURE: レビュー実行に失敗しました。');
  assert.equal(format({
    status: 'failed',
    rateLimitExhausted: true,
    rateLimitBatchStopped: false,
  }), 'OCR_REVIEW_FAILURE: レビュー実行に失敗しました。許可済み候補がすべてレート制限となりました。');
  assert.equal(format({
    status: 'failed',
    rateLimitBatchStopped: true,
  }), 'OCR_REVIEW_FAILURE: レビュー実行に失敗しました。');
  assert.equal(format({
    status: 'success',
    rateLimitExhausted: true,
    rateLimitBatchStopped: true,
    terminalModelSkipped: true,
    coverageIncomplete: true,
  }), null);

  const hostileFacts = format({
    status: 'failed',
    rateLimitExhausted: 'true\nmodel=private-model',
    rateLimitBatchStopped: 'true\nprovider response',
    terminalModelSkipped: 'not_approved Bearer ghp_PRIVATE',
    coverageIncomplete: 'true\nprovider response',
  });
  assert.equal(hostileFacts, 'OCR_REVIEW_FAILURE: レビュー実行に失敗しました。');
  assert.doesNotMatch(hostileFacts, /private-model|Bearer|ghp_PRIVATE|provider response/);
});

test('quota pool diagnostics round-trip fixed bounded fields', () => {
  const { formatQuotaPoolDiagnostic, parseQuotaPoolDiagnostic } = publicFailure;
  const scenarios = [
    { event: 'pool_marked', pool: 'claude', model: 'claude-opus-test-high', reason: 'rate_limited', marks: 1, expiresInMs: 300_000 },
    { event: 'candidate_skipped', pool: 'claude', model: 'claude-sonnet-test-high', reason: 'pool_unavailable', marks: 1, expiresInMs: 291_000 },
    { event: 'candidate_skipped', pool: 'claude', model: 'claude-sonnet-test-high', reason: 'probes_exhausted', marks: 2, expiresInMs: 0 },
    { event: 'recovery_probe', pool: 'gemini', model: 'gemini-4-test-high', reason: 'expired', marks: 1, expiresInMs: 0 },
    { event: 'pool_cleared', pool: 'gemini', model: 'gemini-4-test-high', reason: 'recovered', marks: 1, expiresInMs: null },
    { event: 'pool_disabled', pool: 'unavailable', model: 'unavailable', reason: 'config_invalid', marks: 0, expiresInMs: null },
  ];
  for (const scenario of scenarios) {
    const line = formatQuotaPoolDiagnostic(scenario);
    assert.ok(line.length <= 384, line);
    assert.deepEqual(parseQuotaPoolDiagnostic(line), {
      event: scenario.event,
      pool: scenario.pool,
      model: scenario.model,
      reason: scenario.reason,
      marks: String(scenario.marks),
      expiresInMs: scenario.expiresInMs === null ? 'na' : String(scenario.expiresInMs),
    }, line);
  }
});

test('quota pool diagnostic accepts the implicit singleton pool id', () => {
  const { formatQuotaPoolDiagnostic, parseQuotaPoolDiagnostic } = publicFailure;
  const line = formatQuotaPoolDiagnostic({
    event: 'pool_marked', pool: 'model:unknown-model', model: 'unknown-model',
    reason: 'rate_limited', marks: 1, expiresInMs: 123_000,
  });
  const parsed = parseQuotaPoolDiagnostic(line);
  assert.equal(parsed.pool, 'unavailable');
  assert.equal(parsed.model, 'unknown-model');
  const redacted = formatQuotaPoolDiagnostic({
    event: 'pool_marked', pool: 'claude', model: 'sk-sk-credential-shaped-value-with-enough-length',
    reason: 'rate_limited', marks: 1, expiresInMs: 300_000,
  });
  assert.match(redacted, /^OCR_QUOTA_POOL_DIAGNOSTIC event=pool_marked pool=claude model=unavailable /);
  assert.deepEqual(parseQuotaPoolDiagnostic(redacted), {
    event: 'pool_marked', pool: 'claude', model: 'unavailable',
    reason: 'rate_limited', marks: '1', expiresInMs: '300000',
  });
});

test('quota pool diagnostic rejects untrusted or malformed diagnostic lines', () => {
  const { parseQuotaPoolDiagnostic } = publicFailure;
  for (const line of [
    'OCR_QUOTA_POOL_DIAGNOSTIC event=unknown pool=claude model=m reason=rate_limited marks=1 expires_in_ms=1',
    'OCR_QUOTA_POOL_DIAGNOSTIC event=pool_marked pool=UPPER model=m reason=rate_limited marks=1 expires_in_ms=1',
    'OCR_QUOTA_POOL_DIAGNOSTIC event=pool_marked pool=claude model=m reason=rate_limited marks=99999 expires_in_ms=1',
    'OCR_QUOTA_POOL_DIAGNOSTIC event=pool_marked pool=claude model=m reason=rate_limited marks=1 expires_in_ms=999999999999',
    'OCR_QUOTA_POOL_DIAGNOSTIC event=pool_marked pool=claude model=claude-opus-test-high reason=something_else marks=1 expires_in_ms=1',
    `OCR_QUOTA_POOL_DIAGNOSTIC event=pool_marked pool=claude model=${'a'.repeat(200)} reason=rate_limited marks=1 expires_in_ms=1`,
    'OCR_QUOTA_POOL_DIAGNOSTIC event=pool_marked model=claude-opus-test-high reason=rate_limited marks=1',
  ]) {
    assert.equal(parseQuotaPoolDiagnostic(line), null, line);
  }
});
