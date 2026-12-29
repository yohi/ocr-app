import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { formatModelSummary, renderModelSummary } from './write-model-summary.mjs';
import { reviewModelCatalogSha256 } from './review-model-catalog-source.mjs';

const catalogFixture = JSON.parse(readFileSync(new URL('../config/review-model-catalog.json', import.meta.url), 'utf8'));

function catalogVariables(catalog) {
  return {
    OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(catalog),
    OCR_REVIEW_MODEL_CATALOG_SHA256: reviewModelCatalogSha256(catalog),
  };
}

function catalogWithModel(modelId) {
  const catalog = structuredClone(catalogFixture);
  const certified = catalog.models.find(entry => entry.certification_status === 'certified');
  catalog.models.push({ ...certified, model_id: modelId,
    certification_reference: `sha256:${'e'.repeat(64)}`, allowed_fallbacks: [] });
  return catalog;
}

test('summary labels decision configuration and the configured reviewer separately', () => {
  const summary = formatModelSummary({
    reviewModelCatalog: catalogFixture,
    mode: 'off', enabled: 'true', configuredDecisionModel: 'parallel/decisions-fast:free',
    configuredReviewModel: 'gemini-3.8-flash-medium',
    decision: { decision_status: 'succeeded', egress_status: 'allowed' },
    selectedRoute: { selected_model_id: 'claude-opus-5-5-high', route_source: 'model_decision' },
  });
  assert.match(summary, /判断特化LLM \| 有効/);
  assert.ok(summary.includes('判断特化LLMモデル（設定） | 設定済み（ID非表示）'));
  assert.match(summary, /判断結果 \| `succeeded`/);
  assert.match(summary, /判断API送信状態 \| `allowed`/);
  assert.match(summary, /レビュー既定モデル（設定） \| `gemini-3\.8-flash-medium`/);
  assert.match(summary, /レビュー選択モデル（実行証明ではない） \| `claude-opus-5-5-high`/);
  assert.match(summary, /レビュー実行モデル（監査記録） \| 未確定（有効な監査記録なし）/);
});

test('summary reports executed model from audit rather than confusing it with the selected model', () => {
  const summary = formatModelSummary({
    reviewModelCatalog: catalogFixture,
    mode: 'enforce', enabled: 'true', configuredReviewModel: 'gemini-3.8-flash-medium',
    decision: { decision_status: 'unavailable', egress_status: 'allowed' },
    selectedRoute: { selected_model_id: 'claude-opus-5-5-high', route_source: 'deterministic_fallback' },
    audit: { executed_review_model: 'claude-sonnet-5-5-high',
      attempted_review_models: ['claude-opus-5-5-high', 'claude-sonnet-5-5-high'] },
  });
  assert.match(summary, /レビュー選択モデル（実行証明ではない） \| `claude-opus-5-5-high`/);
  assert.match(summary, /レビュー実行モデル（監査記録） \| `claude-sonnet-5-5-high`/);
  assert.match(summary, /レビュー試行モデル（監査記録） \| `claude-opus-5-5-high`, `claude-sonnet-5-5-high`/);
  assert.match(summary, /モデル選択元 \| `deterministic_fallback`/);
});

test('disabled decision LLM and missing audit never claim model execution', () => {
  const summary = formatModelSummary({
    reviewModelCatalog: catalogFixture,
    mode: 'off', enabled: 'false', configuredReviewModel: 'gemini-3.8-flash-medium',
  });
  assert.match(summary, /判断特化LLM \| 無効/);
  assert.match(summary, /判断結果 \| 未要求（無効）/);
  assert.match(summary, /レビュー実行モデル（監査記録） \| 未確定/);
  assert.match(summary, /レビュー試行モデル（監査記録） \| 未確認/);
});

test('summary distinguishes deterministic routing activation from Decision LLM activation', () => {
  const summary = formatModelSummary({
    reviewModelCatalog: catalogFixture,
    mode: 'off', enabled: 'false', reviewModelRoutingEnabled: 'true',
    configuredReviewModel: 'gemini-3.8-flash-medium',
    decision: { decision_status: 'disabled', egress_status: 'not_checked' },
  });
  assert.match(summary, /判断特化LLM \| 無効/);
  assert.match(summary, /動的モデルRouting \| 有効/);
});

test('untrusted model IDs cannot inject markdown into the GitHub Summary', () => {
  const secret = 'SECRET_SENTINEL';
  const summary = formatModelSummary({
    reviewModelCatalog: catalogFixture,
    mode: 'not-a-mode', enabled: 'bad-value',
    configuredDecisionModel: 'test\n| ' + secret + ' |',
    configuredReviewModel: 'test\n| ' + secret + ' |',
    selectedRoute: { selected_model_id: 'bad' + String.fromCharCode(96) + secret, route_source: 'bad\n' + secret },
    audit: { executed_review_model: 'bad\n' + secret, attempted_review_models: ['bad\n' + secret] },
  });
  assert.doesNotMatch(summary, /SECRET_SENTINEL/);
  assert.match(summary, /ルーティングモード \| 未確認/);
  assert.match(summary, /レビュー実行モデル（監査記録） \| 未確認/);
});

test('summary refuses malformed or unbound runtime records without throwing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocr-model-summary-'));
  try {
    mkdirSync(join(dir, 'ocr-routing'));
    writeFileSync(join(dir, 'ocr-routing', 'final.json'), JSON.stringify({
      workflow_run_id: '123', executed_review_model: 'fake-model',
    }));
    writeFileSync(join(dir, 'ocr-routing', 'decision.json'), 'not-json');
    const summary = await renderModelSummary({ env: {
      GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', COMMIT_SHA: 'a'.repeat(40),
      DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true', RUNNER_TEMP: dir,
      OCR_LLM_MODEL: 'gemini-3.8-flash-medium',
    } });
    assert.match(summary, /レビュー実行モデル（監査記録） \| 未確定/);
    assert.match(summary, /判断結果 \| 未確認/);
    assert.doesNotMatch(summary, /fake-model/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summary never publishes unlisted or credential-shaped configured or audited model IDs', () => {
  const unlisted = 'private-provider/unlisted-model-v9';
  const secret = 'ghp_dummy_secret_token_1234567890';
  const summary = formatModelSummary({
    reviewModelCatalog: catalogFixture,
    mode: 'off',
    enabled: 'true',
    configuredDecisionModel: secret,
    configuredReviewModel: unlisted,
    selectedRoute: { selected_model_id: unlisted, route_source: 'model_decision' },
    audit: {
      executed_review_model: secret,
      attempted_review_models: [unlisted, secret],
    },
  });

  assert.doesNotMatch(summary, /private-provider|ghp_dummy_secret/);
  assert.match(summary, /判断特化LLMモデル（設定） \| 設定済み（ID非表示）/);
  assert.match(summary, /レビュー既定モデル（設定） \| 未確認/);
  assert.match(summary, /レビュー選択モデル（実行証明ではない） \| 未確認/);
  assert.match(summary, /レビュー実行モデル（監査記録） \| 未確認/);
  assert.match(summary, /レビュー試行モデル（監査記録） \| 未確認/);
});

test('summary redacts credential-shaped IDs even when catalog-listed', () => {
  for (const credentialId of [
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
    const summary = formatModelSummary({
      reviewModelCatalog: catalogWithModel(credentialId),
      mode: 'off', enabled: 'true',
      configuredReviewModel: credentialId,
      selectedRoute: { selected_model_id: credentialId, route_source: 'model_decision' },
      audit: { executed_review_model: credentialId, attempted_review_models: [credentialId] },
    });
    assert.ok(!summary.includes(credentialId), credentialId);
    assert.match(summary, /レビュー既定モデル（設定） \| 未確認/);
    assert.match(summary, /レビュー実行モデル（監査記録） \| 未確認/);
    assert.match(summary, /レビュー試行モデル（監査記録） \| 未確認/);
  }
});

test('summary preserves catalog-listed model IDs with ordinary sk-hyphen substrings', () => {
  for (const modelId of [
    'task-processor-execution-model',
    'disk-cache-execution-model',
  ]) {
    const summary = formatModelSummary({
      reviewModelCatalog: catalogWithModel(modelId),
      mode: 'off',
      enabled: 'false',
      configuredReviewModel: modelId,
      selectedRoute: { selected_model_id: modelId, route_source: 'model_decision' },
      audit: { executed_review_model: modelId, attempted_review_models: [modelId] },
    });
    assert.ok(summary.includes(`\`${modelId}\``), modelId);
  }
});

test('rendered summary checks the configured review model against the trusted catalog', async () => {
  const unlisted = 'private-provider/unlisted-model-v9';
  const summary = await renderModelSummary({ env: {
    DECISION_ROUTING_MODE: 'off',
    DECISION_LLM_ENABLED: 'false',
    OCR_LLM_MODEL: unlisted,
  } });

  assert.doesNotMatch(summary, /private-provider\/unlisted-model-v9/);
  assert.match(summary, /レビュー既定モデル（設定） \| 未確認/);
});

test('summary uses safe active model IDs from the hash-verified runtime catalog', async () => {
  const runtimeModel = 'external-provider/reviewer-v2';
  const credentialModel = 'ghp_dummy_secret_token_1234567890';
  const catalog = catalogWithModel(runtimeModel);
  catalog.models.push({ ...catalog.models.at(-1), model_id: credentialModel,
    certification_reference: `sha256:${'f'.repeat(64)}` });

  const runtimeSummary = await renderModelSummary({ env: {
    ...catalogVariables(catalog), DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'false',
    OCR_LLM_MODEL: runtimeModel,
  } });
  assert.match(runtimeSummary, /レビュー既定モデル（設定） \| `external-provider\/reviewer-v2`/);

  const credentialSummary = await renderModelSummary({ env: {
    ...catalogVariables(catalog), DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'false',
    OCR_LLM_MODEL: credentialModel,
  } });
  assert.doesNotMatch(credentialSummary, /ghp_dummy_secret_token/);
  assert.match(credentialSummary, /レビュー既定モデル（設定） \| 未確認/);
});

test('plain-off summary reads catalog metadata without importing Ajv', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ocr-model-summary-no-ajv-'));
  try {
    const preload = join(directory, 'deny-ajv.cjs');
    writeFileSync(preload, [
      "const Module = require('node:module');",
      'const originalLoad = Module._load;',
      "Module._load = function(request, ...args) {",
      "  if (request.includes('ajv/dist/2020.js')) throw new Error('AJV_IMPORTED_BY_OFF_SUMMARY');",
      '  return originalLoad.call(this, request, ...args);',
      '};',
    ].join('\n'));
    const runtimeModel = 'external-provider/reviewer-v2';
    const moduleUrl = new URL('./write-model-summary.mjs', import.meta.url).href;
    const script = `
      const { renderModelSummary } = await import(${JSON.stringify(moduleUrl)});
      const summary = await renderModelSummary({ env: JSON.parse(process.env.TEST_SUMMARY_ENV) });
      if (!summary.includes('external-provider/reviewer-v2')) throw new Error('OFF_SUMMARY_CATALOG_MISSING');
    `;
    const env = {
      ...catalogVariables(catalogWithModel(runtimeModel)),
      DECISION_ROUTING_MODE: 'off',
      DECISION_LLM_ENABLED: 'false',
      OCR_LLM_MODEL: runtimeModel,
    };
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: `--require=${preload}`,
        TEST_SUMMARY_ENV: JSON.stringify(env),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('summary never falls back to the checked-in catalog when Variables are missing or mismatched', async () => {
  const secret = 'ghp_private_catalog_sentinel';
  const mismatchedCatalog = structuredClone(catalogFixture);
  mismatchedCatalog.models.push({ ...mismatchedCatalog.models[0], model_id: secret,
    certification_reference: `sha256:${'f'.repeat(64)}`, allowed_fallbacks: [] });
  const invalidInputs = [
    {},
    {
      OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(mismatchedCatalog),
      OCR_REVIEW_MODEL_CATALOG_SHA256: `sha256:${'0'.repeat(64)}`,
    },
  ];

  for (const catalogInput of invalidInputs) {
    const summary = await renderModelSummary({ env: {
      ...catalogInput, DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'false',
      OCR_LLM_MODEL: 'gemini-3.8-flash-medium',
    } });
    assert.doesNotMatch(summary, /gemini-3\.8-flash-medium|ghp_private_catalog_sentinel/);
    assert.match(summary, /レビュー既定モデル（設定） \| 未確認/);
  }
});

test('summary reflects decision model configuration without publishing its ID', async () => {
  const summary = await renderModelSummary({ env: {
    ...catalogVariables(catalogFixture),
    DECISION_ROUTING_MODE: 'off',
    DECISION_LLM_ENABLED: 'true',
    DECISION_LLM_MODEL_ID: 'parallel/decisions-fast:free',
    OCR_LLM_MODEL: 'gemini-3.8-flash-medium',
  } });
  assert.ok(summary.includes('判断特化LLMモデル（設定） | 設定済み（ID非表示）'));
  assert.doesNotMatch(summary, /parallel\/decisions-fast:free/);
  assert.ok(summary.includes('レビュー既定モデル（設定） | `gemini-3.8-flash-medium`'));
});

test('missing configured decision model is not reported as a fixed provider model', () => {
  const summary = formatModelSummary({ mode: 'off', enabled: 'true' });
  assert.ok(summary.includes('判断特化LLMモデル（設定） | 未確認'));
});

test('summary displays a run-audited independent terminal without claiming certified quality', () => {
  const terminal = 'gemini-4-neon-high';
  const summary = formatModelSummary({
    mode: 'off', enabled: 'true', configuredReviewModel: terminal, reviewModelCatalog: catalogFixture,
    selectedRoute: { selected_model_id: 'claude-opus-5-5-high', terminal_model_id: terminal },
    audit: { effective_mode: 'off', decision_llm_enabled: true, executed_review_model: null,
      host_success_model: terminal, attempted_review_models: ['claude-opus-5-5-high', terminal] },
  });
  assert.match(summary, /gemini-4-neon-high.*Terminal・品質保証対象外/);
});

test('summary distinguishes decision proposal, effective strategy, risk floor, and ceiling', () => {
  const modelId = catalogFixture.strategies.fast.preferred_model_id;
  const summary = formatModelSummary({
    mode: 'enforce',
    enabled: 'true',
    configuredReviewModel: modelId,
    reviewModelCatalog: catalogFixture,
    selectedRoute: {
      decision_proposal: 'deep',
      proposed_strategy: 'fast',
      selected_strategy: 'fast',
      risk_floor: 'fast',
      strategy_ceiling: 'fast',
      selected_model_id: modelId,
      route_source: 'deterministic_fallback',
    },
    audit: {
      selected_review_model: modelId,
      executed_review_model: modelId,
      attempted_review_models: [modelId],
    },
  });
  assert.ok(summary.includes('| 判断特化LLM | 有効 |'));
  assert.ok(summary.includes('| 判断LLMの提案 | `deep` |'));
  assert.ok(summary.includes('| ポリシー適用後の提案戦略 | `fast` |'));
  assert.ok(summary.includes('| 実効レビュー戦略 | `fast` |'));
  assert.ok(summary.includes('| リスク下限 | `fast` |'));
  assert.ok(summary.includes('| 戦略上限 | `fast` |'));
});

test('summary redacts invalid route tier fields to fixed unknown values', () => {
  const modelId = catalogFixture.strategies.fast.preferred_model_id;
  const summary = formatModelSummary({
    mode: 'enforce',
    enabled: 'true',
    configuredReviewModel: modelId,
    reviewModelCatalog: catalogFixture,
    selectedRoute: {
      decision_proposal: 'private prompt text',
      proposed_strategy: 'private strategy',
      selected_strategy: 'private selection',
      risk_floor: 'private risk',
      strategy_ceiling: 'private ceiling',
      selected_model_id: modelId,
      route_source: 'deterministic_fallback',
    },
  });
  assert.doesNotMatch(summary, /private prompt text|private strategy|private selection|private risk|private ceiling/);
  assert.ok(summary.includes('| 判断LLMの提案 | 未確認 |'));
  assert.ok(summary.includes('| ポリシー適用後の提案戦略 | 未確認 |'));
  assert.ok(summary.includes('| 実効レビュー戦略 | 未確認 |'));
  assert.ok(summary.includes('| リスク下限 | 未確認 |'));
  assert.ok(summary.includes('| 戦略上限 | 未確認 |'));
});

test('summary does not present a shadow proposal as the effective strategy', () => {
  const summary = formatModelSummary({
    mode: 'shadow',
    enabled: 'true',
    selectedRoute: {
      decision_proposal: 'deep',
      proposed_strategy: 'fast',
      selected_strategy: null,
      risk_floor: 'fast',
      strategy_ceiling: 'fast',
      selected_model_id: null,
      route_source: 'deterministic_fallback',
    },
  });
  assert.ok(summary.includes('| ポリシー適用後の提案戦略 | `fast` |'));
  assert.ok(summary.includes('| 実効レビュー戦略 | 未確認 |'));
});

test('summary states that the decision cannot change a strategy whose floor equals its ceiling', () => {
  const row = /\| 判断LLMの最終選択への影響 \| (.*) \|/;
  const bounded = formatModelSummary({ mode: 'off', enabled: 'true', selectedRoute: { risk_floor: 'deep', strategy_ceiling: 'deep' } });
  assert.equal(bounded.match(row)?.[1], 'なし（リスク下限と戦略上限が一致）');
  assert.equal(formatModelSummary({ mode: 'off', enabled: 'true' }).match(row)?.[1], '未確認');
});
