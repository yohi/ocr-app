import fs from 'node:fs';
import { join } from 'node:path';
import { createRunBindingFromEnv, assertSerializedRunBindingMatches } from './ocr-run-binding.mjs';
import { validateRoutingDecisionRecord, validateRoutingAudit } from './ocr-routing-audit.mjs';
import { isCredentialShapedModelId } from './credential-shaped-model-id.mjs';

const MAX_BYTES = 64 * 1024;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const NON_ACTIVE_CERTIFICATION_STATUSES = new Set(['pending', 'suspended', 'revoked']);
const MODES = new Set(['off', 'shadow', 'enforce']);
const DECISION_STATUSES = new Set(['succeeded', 'unavailable', 'not_requested', 'invalid_response', 'disabled', 'deterministic_skip']);
const EGRESS_STATUSES = new Set(['allowed', 'denied', 'not_checked']);
const ROUTE_SOURCES = new Set(['model_decision', 'deterministic_fallback', 'not_requested']);
const STRATEGIES = new Set(['fast', 'deep']);
const UNKNOWN = '未確認';
const BACKTICK = String.fromCharCode(96);
const enumValue = (value, allowed) => allowed.has(value) ? BACKTICK + value + BACKTICK : UNKNOWN;

function loadTrustedReviewModelIds(catalog) {
  if (catalog?.schema_version !== '1' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(catalog.catalog_version)
    || !Array.isArray(catalog.models) || catalog.models.length === 0) return new Set();
  const ids = new Set();
  const trustedIds = new Set();
  for (const entry of catalog.models) {
    if (typeof entry?.model_id !== 'string' || !MODEL_ID.test(entry.model_id)
      || entry.catalog_version !== catalog.catalog_version || ids.has(entry.model_id)) return new Set();
    ids.add(entry.model_id);
    if (entry.certification_status === 'certified'
      && typeof entry.certification_reference === 'string'
      && /^sha256:[0-9a-f]{64}$/.test(entry.certification_reference)) {
      if (!isCredentialShapedModelId(entry.model_id)) trustedIds.add(entry.model_id);
      continue;
    }
    if (!NON_ACTIVE_CERTIFICATION_STATUSES.has(entry.certification_status)
      || entry.certification_reference !== null) return new Set();
  }
  return trustedIds;
}

const model = (value, trustedIds) => typeof value === 'string'
  && MODEL_ID.test(value) && !isCredentialShapedModelId(value) && trustedIds.has(value)
  ? BACKTICK + value + BACKTICK : UNKNOWN;

function decisionModelSetting(value) {
  return typeof value === 'string' && value.length > 0 ? '設定済み（ID非表示）' : UNKNOWN;
}

function readValidatedRecord(runTemp, filename, binding, validate) {
  try {
    if (typeof runTemp !== 'string' || !runTemp || !binding) return null;
    const path = join(runTemp, 'ocr-routing', filename);
    const stat = fs.lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) return null;
    const record = JSON.parse(fs.readFileSync(path, 'utf8'));
    validate(record);
    assertSerializedRunBindingMatches(binding, record);
    return record;
  } catch {
    return null;
  }
}

export function formatModelSummary({
  mode, enabled, reviewModelRoutingEnabled = 'false', configuredDecisionModel, configuredReviewModel,
  decision = null, selectedRoute = null, audit = null, reviewModelCatalog = null,
} = {}) {
  const trustedReviewModelIds = loadTrustedReviewModelIds(reviewModelCatalog);
  const decisionEnabled = enabled === 'true';
  let decisionSetting = UNKNOWN;
  if (enabled === 'true') {
    decisionSetting = '有効';
  } else if (enabled === 'false') {
    decisionSetting = '無効';
  }
  let routingSetting = UNKNOWN;
  if (reviewModelRoutingEnabled === 'true') routingSetting = '有効';
  else if (reviewModelRoutingEnabled === 'false') routingSetting = '無効';
  const chosen = model(selectedRoute?.selected_model_id ?? audit?.selected_review_model ?? null, trustedReviewModelIds);
  const terminal = selectedRoute?.terminal_model_id;
  const auditedTerminal = mode === 'off' && decisionEnabled && audit?.effective_mode === 'off' &&
    audit.decision_llm_enabled === true && terminal === configuredReviewModel &&
    typeof terminal === 'string' && MODEL_ID.test(terminal) && !isCredentialShapedModelId(terminal) &&
    audit.attempted_review_models?.includes(terminal);
  if (auditedTerminal) trustedReviewModelIds.add(terminal);
  const actualModelId = audit?.executed_review_model ?? null;
  const actual = actualModelId === null
    ? (auditedTerminal && audit.host_success_model === terminal
      ? model(terminal, trustedReviewModelIds) + '（Terminal・品質保証対象外）'
      : '未確定（有効な監査記録なし）')
    : model(actualModelId, trustedReviewModelIds);
  let attempts = UNKNOWN;
  if (audit !== null) {
    if (audit.attempted_review_models?.length) {
      attempts = audit.attempted_review_models.map(value => model(value, trustedReviewModelIds)).join(', ');
    } else {
      attempts = 'なし';
    }
  }
  let status = UNKNOWN;
  let egress = UNKNOWN;
  if (decision) {
    status = enumValue(decision.decision_status, DECISION_STATUSES);
    egress = enumValue(decision.egress_status, EGRESS_STATUSES);
  } else if (enabled === 'false') {
    status = '未要求（無効）';
    egress = '未要求（無効）';
  }
  const routeSource = selectedRoute ? enumValue(selectedRoute.route_source, ROUTE_SOURCES) : UNKNOWN;
  const decisionProposal = selectedRoute ? enumValue(selectedRoute.decision_proposal, STRATEGIES) : UNKNOWN;
  const proposedStrategy = selectedRoute ? enumValue(selectedRoute.proposed_strategy, STRATEGIES) : UNKNOWN;
  const effectiveStrategy = selectedRoute ? enumValue(selectedRoute.selected_strategy, STRATEGIES) : UNKNOWN;
  const riskFloor = selectedRoute ? enumValue(selectedRoute.risk_floor, STRATEGIES) : UNKNOWN;
  const strategyCeiling = selectedRoute ? enumValue(selectedRoute.strategy_ceiling, STRATEGIES) : UNKNOWN;
  const decisionBounded = STRATEGIES.has(selectedRoute?.risk_floor) && selectedRoute.risk_floor === selectedRoute.strategy_ceiling;
  const rows = [
    ['判断特化LLM', decisionSetting],
    ['判断特化LLMモデル（設定）', decisionModelSetting(configuredDecisionModel)],
    ['判断特化LLM経路', 'OpenRouter Decisions API'],
    ['判断結果', status],
    ['判断API送信状態', egress],
    ['ルーティングモード', enumValue(mode, MODES)],
    ['動的モデルRouting', routingSetting],
    ['レビュー既定モデル（設定）', model(configuredReviewModel, trustedReviewModelIds)],
    ['判断LLMの提案', decisionProposal],
    ['ポリシー適用後の提案戦略', proposedStrategy],
    ['実効レビュー戦略', effectiveStrategy],
    ['リスク下限', riskFloor],
    ['戦略上限', strategyCeiling],
    ['判断LLMの最終選択への影響', decisionBounded ? 'なし（リスク下限と戦略上限が一致）' : UNKNOWN],
    ['レビュー選択モデル（実行証明ではない）', chosen],
    ['モデル選択元', routeSource],
    ['レビュー実行モデル（監査記録）', actual],
    ['レビュー試行モデル（監査記録）', attempts],
  ];
  // A configured model is not evidence that a call occurred or succeeded.
  const note = decisionEnabled
    ? '※ 判断特化LLMの有効設定はAPI呼び出し成功を意味しません。実行モデルは当該Runに一致する有効な監査レコードがある場合のみ表示します。'
    : '※ 判断特化LLMモデルは設定値です。無効時には呼び出しを意味しません。監査未確定のモデルは実行済みと扱いません。';
  return [
    '## OpenCodeReview — LLM Summary',
    '',
    '| 項目 | 値 |',
    '| --- | --- |',
    ...rows.map(([label, value]) => '| ' + label + ' | ' + value + ' |'),
    '',
    note,
    '',
  ].join('\n');
}

export async function renderModelSummary({ env = process.env } = {}) {
  let reviewModelCatalog = null;
  const routingEnabled = (env.DECISION_ROUTING_MODE || 'off') !== 'off'
    || env.DECISION_LLM_ENABLED === 'true'
    || env.REVIEW_MODEL_ROUTING_ENABLED === 'true';
  try {
    if (routingEnabled) {
      const { loadReviewModelCatalogFromEnv } = await import('./review-model-catalog-source.mjs');
      reviewModelCatalog = loadReviewModelCatalogFromEnv(env).catalog;
    } else {
      const { loadReviewModelCatalogForDiagnosticsFromEnv } = await import('./review-model-catalog-metadata.mjs');
      reviewModelCatalog = loadReviewModelCatalogForDiagnosticsFromEnv(env).catalog;
    }
  } catch { /* Invalid or absent Variables must not fall back to checked-in configuration. */ }
  let binding = null;
  try { binding = createRunBindingFromEnv(env); } catch { /* No trusted run binding: show configuration only. */ }
  const runTemp = env.RUNNER_TEMP;
  const decision = readValidatedRecord(runTemp, 'decision.json', binding, validateRoutingDecisionRecord);
  const audit = readValidatedRecord(runTemp, 'final.json', binding, validateRoutingAudit);
  let selectedRoute = null;
  try {
    if (binding && typeof runTemp === 'string' && runTemp && fs.existsSync(join(runTemp, 'ocr-selected-route.json'))) {
      // Lazy import: legacy runs may never install the routing module's Ajv dependency.
      const { readSelectedReviewRoute } = await import('./prepare-review-routing.mjs');
      selectedRoute = readSelectedReviewRoute({ runBinding: binding, runTemp });
    }
  } catch { /* A missing or invalid route must never be presented as selected. */ }
  return formatModelSummary({
    mode: env.DECISION_ROUTING_MODE,
    enabled: env.DECISION_LLM_ENABLED,
    reviewModelRoutingEnabled: env.REVIEW_MODEL_ROUTING_ENABLED || 'false',
    configuredDecisionModel: env.DECISION_LLM_MODEL_ID,
    configuredReviewModel: env.OCR_LLM_MODEL || 'gemini-3.8-flash-medium',
    reviewModelCatalog,
    decision, selectedRoute, audit,
  });
}

if (import.meta.url === 'file://' + process.argv[1]) {
  try {
    const outputPath = process.env.GITHUB_STEP_SUMMARY;
    if (typeof outputPath !== 'string' || !outputPath) throw new Error('missing summary path');
    fs.appendFileSync(outputPath, await renderModelSummary(), 'utf8');
  } catch {
    console.error('MODEL_SUMMARY_UNAVAILABLE');
    process.exitCode = 1;
  }
}
