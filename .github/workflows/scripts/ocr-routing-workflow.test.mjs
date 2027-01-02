import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const workflow = fs.readFileSync(new URL('../ocr-engine.yml', import.meta.url), 'utf8');
const routingReview = fs.readFileSync(new URL('./run-routing-review.mjs', import.meta.url), 'utf8');
const step = name => workflow.split(`- name: ${name}`)[1]?.split('\n      - name:')[0] ?? '';
const condition = name => step(name).match(/^        if: (.+)$/m)?.[1] ?? '';

test('PR Summary publisher receives configured reviewer model in off, shadow, and enforce paths', () => {
  const legacy = step('Post review comments');
  const enforce = step('Publish enforce review');
  const jobHeader = workflow.split('    steps:')[0];
  assert.match(jobHeader, /OCR_LLM_MODEL:\s*\$\{\{\s*vars\.OCR_LLM_MODEL\s*\|\|\s*'gemini-3\.8-flash-medium'\s*\}\}/);
  assert.doesNotMatch(legacy, /OCR_LLM_MODEL:/);
  assert.ok(legacy.includes('DECISION_LLM_MODEL_ID: ${{ vars.DECISION_LLM_MODEL_ID'));
  assert.doesNotMatch(enforce, /OCR_LLM_MODEL:/);
  assert.match(legacy, /post-ocr-comments\.mjs/);
  assert.match(enforce, /postReview/);
  assert.match(legacy, /EXPECTED_SHA:/);
  assert.match(enforce, /COMMIT_SHA:/);
  // Display reporting must not affect existing review authorization or publishing.
  assert.match(legacy, /steps\.finalize-routing\.outcome == 'success'/);
  assert.match(enforce, /steps\.routing-gate\.outputs\.PUBLISH_AUTHORIZED == 'true'/);
});

test('Actions Summary displays decision settings and evidence-backed reviewer model without changing the gate', () => {
  const summary = step('Write LLM model summary');
  const jobHeader = workflow.split('    steps:')[0];
  assert.match(summary, /if: always\(\) && steps\.target\.outputs\.internal == 'true'/);
  assert.match(summary, /continue-on-error: true/);
  assert.match(summary, /GITHUB_RUN_ID: \u0024\{\{ github\.run_id \}\}/);
  assert.match(summary, /GITHUB_RUN_ATTEMPT: \u0024\{\{ github\.run_attempt \}\}/);
  assert.match(summary, /COMMIT_SHA: \u0024\{\{ github\.event\.client_payload\.commit_sha \}\}/);
  assert.match(summary, /DECISION_LLM_ENABLED: \u0024\{\{ env\.DECISION_LLM_ENABLED \}\}/);
  assert.match(jobHeader, /OCR_LLM_MODEL:\s*\$\{\{\s*vars\.OCR_LLM_MODEL\s*\|\|\s*'gemini-3\.8-flash-medium'\s*\}\}/);
  assert.doesNotMatch(summary, /OCR_LLM_MODEL:/);
  assert.ok(summary.includes('DECISION_LLM_MODEL_ID: ${{ vars.DECISION_LLM_MODEL_ID'));
  assert.match(summary, /write-model-summary\.mjs/);
  assert.doesNotMatch(summary, /gh api|curl|publish-routing-review|post-ocr-comments/);
  assert.match(step('Finalize routing audit'), /writeRoutingAudit/);
  assert.match(step('Update Check Run completed'), /update-check-run\.mjs/);
});

test('workflow supplies one variable-backed catalog pair and routing stages use the shared loader', () => {
  const jobHeader = workflow.split('    steps:')[0];
  assert.match(jobHeader, /OCR_REVIEW_MODEL_CATALOG_JSON:\s*\$\{\{\s*vars\.OCR_REVIEW_MODEL_CATALOG_JSON\s*\|\|\s*''\s*\}\}/);
  assert.match(jobHeader, /OCR_REVIEW_MODEL_CATALOG_SHA256:\s*\$\{\{\s*vars\.OCR_REVIEW_MODEL_CATALOG_SHA256\s*\|\|\s*''\s*\}\}/);

  for (const name of ['Prepare dynamic routing', 'Run Antigravity review host', 'Finalize routing audit',
    'Reauthorize routing audit upload', 'Evaluate routing publish eligibility', 'Publish enforce review']) {
    const body = step(name);
    assert.match(body, /process\.env/, `${name} must receive the job environment`);
    if (name !== 'Prepare dynamic routing') {
      assert.match(body, /loadReviewModelCatalogFromEnv/);
      assert.doesNotMatch(body, /config\/review-model-catalog\.json/);
    }
  }

  const prepare = fs.readFileSync(new URL('./prepare-review-routing.mjs', import.meta.url), 'utf8');
  assert.match(prepare, /loadReviewModelCatalogFromEnv/);
  assert.doesNotMatch(prepare, /readTrusted\('\.github\/workflows\/config\/review-model-catalog\.json'\)/);
});

test('routing upload reauthorization receives the fixed review result path from its own step environment', () => {
  const reauthorize = step('Reauthorize routing audit upload');
  assert.match(reauthorize, /^        env:\n(?:(?!^        run:).*\n)*?          OCR_RESULT_PATH: \/tmp\/ocr-result\.json$/m);
});

test('host receives bounded batch sizing overrides from repository variables', () => {
  const host = step('Run Antigravity review host');
  for (const key of ['ANTIGRAVITY_MAX_DIFF_CHARS', 'ANTIGRAVITY_MAX_FILES_PER_BATCH']) {
    assert.ok(host.includes(`${key}: \${{ vars.${key} || '' }}`));
  }
  assert.match(host, /const limits = \{ \.\.\.resolveBatchLimits\(process\.env\), maxPromptBytes \};/);
  assert.match(host, /OCR_MAX_PROMPT_BYTES:.*60000/);
});

test('timeout recovery preserves chronological audit index wiring and skips thread resolution after failed review', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /timeoutRecovery: !glmCanary && process\.env\.OCR_TIMEOUT_RECOVERY === 'true'/);
  assert.match(host, /onRecoveryReceipt: receipt => recoveryReceipts\.push\(receipt\)/);
  assert.match(host, /batchIndex: index \+ 1/);
  assert.match(host, /OCR_BATCH_DIAGNOSTIC/);
  for (const name of ['Revalidate PR head before thread resolution', 'Resolve fixed review threads']) {
    assert.match(condition(name), /steps\.host-review\.outcome == 'success'/);
    assert.match(condition(name), /steps\.validate-review\.outcome == 'success'/);
  }
  assert.match(condition('Finalize routing audit'), /always\(\)/);
});

test('the distinct Canary event requires its own admission and bypasses thread resolution', () => {
  assert.match(workflow, /types: \[open_code_review_trigger, open_code_review_glm_canary\]/);
  assert.match(workflow, /group:.*github\.event\.action == 'open_code_review_glm_canary' && 'ocr-engine-glm-fast-canary'/);
  assert.match(step('Authorize GLM Fast Review canary'), /readGlmCanaryGrant/);
  const host = step('Run Antigravity review host');
  assert.match(host, /assertGlmCanaryPlan/);
  assert.match(host, /strictFailure: true, includeAll: true/);
  assert.match(host, /timeoutRecovery: !glmCanary &&/);
  assert.match(condition('Resolve fixed review threads'), /github\.event\.action != 'open_code_review_glm_canary'/);
});

test('superseded reviews check HEAD before preparation and cooperate with the active Host stop signal', () => {
  assert.ok(workflow.indexOf('- name: Check current PR head before review preparation') <
    workflow.indexOf('- name: Install routing validator dependencies'));
  assert.match(condition('Run Antigravity review host'), /steps\.initial-head\.outcome == 'success'/);
  const host = step('Run Antigravity review host');
  assert.match(host, /beforeBatch: headGuard\.check/);
  assert.equal((host.match(/reviewAbortSignal: headGuard\.signal/g) ?? []).length, 2);
  assert.match(host, /finally \{\s*headGuard\.stop\(\)/);
  for (const name of ['Finalize routing audit', 'Reauthorize routing audit upload', 'Post review comments']) {
    assert.match(condition(name), /steps\.initial-head\.outcome == 'success'/);
  }
  assert.match(condition('Update Check Run completed'), /always\(\)/);
  assert.match(workflow, /cancel-in-progress: false/);
});

test('parallel review is bounded, opt-in and uses shared quota plus isolated worker state', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /OCR_REVIEW_CONCURRENCY:.*'1'/);
  assert.match(host, /concurrency > 1 \? createParallelQuotaPoolState : createQuotaPoolState/);
  assert.match(host, /workerWorkspaces\?\.workers\[workerIndex\]/);
  assert.match(host, /childEnvironment: workspace\.childEnvironment/);
  assert.match(host, /workerWorkspaces\?\.cleanup\(\)/);
});

test('host creates one run-scoped quota pool state and forwards bounded diagnostics', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /OCR_QUOTA_POOL_TTL_MS:\s*\$\{\{\s*vars\.OCR_QUOTA_POOL_TTL_MS\s*\|\|\s*''\s*\}\}/);
  assert.match(host, /review-model-quota-pools\.json/);
  assert.match(host, /const quotaPoolConfigPath/);
  assert.match(host, /result = await runBatchedReview\(/);
  assert.ok(host.indexOf('let quotaPoolState;') < host.indexOf('result = await runBatchedReview('));
  assert.match(host, /quotaPoolState,\s*reviewAbortSignal: headGuard\.signal,\s*\.\.\.attemptOptions/);
  assert.match(host, /parseQuotaPoolDiagnostic\(line\)/);
  assert.match(host, /!quotaPool/);
});

test('off mode retains legacy Host and skips routing steps', () => {
  assert.match(workflow, /DECISION_ROUTING_MODE/);
  assert.match(workflow, /REVIEW_MODEL_ROUTING_ENABLED: \$\{\{\s*vars\.REVIEW_MODEL_ROUTING_ENABLED \|\| 'false'\s*\}\}/);
  assert.match(step('Run Antigravity review host'), /runRoutingReview/);
  assert.match(step('Run Antigravity review host'), /runRoutingReview\(\{/);
  assert.match(step('Run Antigravity review host'), /env: process\.env/);
  assert.match(step('Run Antigravity review host'), /runHost: options => runHost/);
  assert.match(step('Run Antigravity review host'), /DECISION_ROUTING_MODE == 'off'/);
  assert.match(step('Prepare dynamic routing'), /env\.REVIEW_MODEL_ROUTING_ENABLED == 'true'/);
  const host = step('Run Antigravity review host');
  assert.match(host, /routingEnabled \? createRunBindingFromEnv/);
  assert.match(host, /loadReviewModelCatalogForDiagnosticsFromEnv/);
  assert.match(host, /const loadedCatalog = routingEnabled\s*\?\s*loadReviewModelCatalogFromEnv\(process\.env\)\s*:\s*loadReviewModelCatalogForDiagnosticsFromEnv\(process\.env\)/);
  assert.ok(host.indexOf("await import('./self-repo/.github/workflows/scripts/review-model-catalog-source.mjs')")
    > host.indexOf('const routingEnabled = mode !=='));
  assert.match(host, /if \(routingEnabled\) throw error/);
  assert.match(host, /trustedInputs = !routingEnabled \? \{\} : \{/);
  assert.match(host, /const repoIdentity = \{ repo_id: targetRepo\.id, full_name: targetRepo\.full_name \};/);
  assert.match(host, /authorityParams: !routingEnabled \? undefined/);
  assert.match(host, /runHost: options => runHost\(\{[\s\S]*?cwd: workspace\?\.cwd \?\? 'target-repo',[\s\S]*?\.\.\.options,[\s\S]*?modelCatalog: options\.modelCatalog \?\? catalog,/);
  assert.match(host, /onProgress: chunk => process\.stderr\.write\(chunk\)/);
});

test('Legacy engine consumes a validated compiler plan without Phase A evidence or authorization', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /ocr-internal-context\.json/);
  assert.match(host, /preparePhaseAHostReview\(/);
  assert.match(host, /const \{ phaseACompilation, evidence, compiledPlan, planValidation \} = phaseAReview;/);
  assert.match(host, /batches: compiledPlan\.batches/);
  assert.match(host, /prompt: batch\.prompt/);
  assert.match(host, /onAttemptReceipt: recordAttempt/);
  assert.match(host, /phaseAAttemptOptions\(\{/);
  assert.match(host, /actualMode:\s*phaseACompilation\.actualMode/);
  assert.match(host, /\.\.\.attemptOptions/);
  assert.doesNotMatch(host, /Single-batch fallback|fallbackBatches|evidenceByBatch|buildPrompt\(/);
  assert.match(host, /REVIEW_EXECUTION_FAILED/);
});

test('the production host entrypoint keeps Phase A scope failures terminal', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /preparePhaseAHostReview\(/);
  assert.match(host, /catch\s*\{[\s\S]*?console\.error\('REVIEW_EXECUTION_FAILED'\)[\s\S]*?process\.exitCode = 1;\s*\}/);
  assert.doesNotMatch(host, /PHASE_A_EVIDENCE_SCOPE_INVALID[\s\S]*?actualMode:\s*'legacy'/);
});

test('CodeGraph mode defaults off, skips sandbox work when disabled, and preserves the Legacy host path', () => {
  const jobHeader = workflow.split('    steps:')[0];
  assert.match(jobHeader, /OCR_CODEGRAPH_PHASE_A_MODE:\s*\$\{\{\s*vars\.OCR_CODEGRAPH_PHASE_A_MODE\s*\|\|\s*'off'\s*\}\}/);

  const resolve = step('Resolve CodeGraph Phase A mode');
  assert.match(resolve, /resolvePhaseAMode/);
  assert.match(resolve, /console\.error\(result\.reason\)/);
  assert.match(resolve, /GITHUB_OUTPUT/);

  for (const name of ['Build trusted CodeGraph sandbox image', 'Prepare CodeGraph structural context']) {
    assert.match(condition(name), /steps\.phase-a-config\.outputs\.mode == 'enabled'/);
  }
  assert.match(condition('Gate model host on CodeGraph cleanup'), /phase-a-config\.outputs\.mode == 'enabled'/);

  assert.match(condition('Run Antigravity review host'), /steps\.phase-a-config\.outcome == 'success'/);
  assert.match(condition('Run Antigravity review host'), /phase-a-config\.outputs\.mode == 'off'/);
  assert.match(condition('Run Antigravity review host'), /structural-context\.outputs\.cleanup_safe == 'true'/);
});

test('workflow compiles only the Phase A helper projection and binds each evidence prompt to its batch', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /preparePhaseAHostReview\(/);
  assert.match(host, /requestedMode:\s*process\.env\.OCR_CODEGRAPH_PHASE_A_MODE/);
  assert.match(host, /routingMode:\s*mode/);
  assert.match(host, /routingAuthorized:\s*process\.env\.ROUTING_START_AUTHORIZED === 'true'/);
  assert.match(host, /decisionLlmEnabled,/);
  assert.match(host, /routingPrepared:\s*process\.env\.ROUTING_PREPARE_SUCCEEDED === 'true'/);
  assert.match(condition('Run Antigravity review host'), /env\.DECISION_ROUTING_MODE == 'off' && \(env\.DECISION_LLM_ENABLED == 'true' \|\| env\.REVIEW_MODEL_ROUTING_ENABLED == 'true'\) && steps\.prepare-routing\.outcome == 'success'/);
  assert.match(host, /ROUTING_PREPARE_SUCCEEDED:.*steps\.prepare-routing\.outcome == 'success'/);
  // The shared host-preparation entrypoint owns compilation and validation;
  // its exact evidence array continues into batch execution.
  assert.match(host, /const \{ phaseACompilation, evidence, compiledPlan, planValidation \} = phaseAReview;/);
  assert.match(host, /result = await runBatchedReview\(\{\s*context,\s*batches: compiledPlan\.batches,\s*evidence,/);
  assert.match(host, /phaseAAttemptOptions\(\{/);
  assert.match(host, /actualMode:\s*phaseACompilation\.actualMode/);
  assert.match(host, /\.\.\.attemptOptions/);
  assert.match(host, /typeof phaseACompilation\.reason === 'string'/);
  assert.doesNotMatch(host, /evidence:\s*structural\.evidenceRecords/);
});

test('workflow downgrades only ordinary analysis unavailability and emits bounded Phase A telemetry', () => {
  const host = step('Run Antigravity review host');
  const build = step('Build trusted CodeGraph sandbox image');
  const structural = step('Prepare CodeGraph structural context');
  assert.match(build, /id: codegraph-image/);
  assert.match(structural, /steps\.codegraph-image\.outputs\.available == 'true'/);
  assert.match(condition('Gate model host on CodeGraph cleanup'), /steps\.codegraph-image\.outputs\.available == 'true'/);
  assert.match(condition('Run Antigravity review host'), /steps\.codegraph-image\.outputs\.available != 'true'/);
  assert.match(host, /OCR_CODEGRAPH_IMAGE_REASON/);
  assert.match(host, /OCR_PHASE_A/);
  assert.match(host, /accepted=/);
  assert.match(host, /dropped=/);
  assert.match(host, /prompt_bytes=/);
  assert.match(host, /elapsed_ms=/);
  assert.match(host, /compiledPlan\.diagnostics/);
  assert.match(host, /accepted=\$\{acceptedEvidenceCount\}/);
  assert.match(host, /dropped=\$\{droppedEvidenceCount\}/);
  assert.doesNotMatch(host, /console\.(?:log|error)\([^)]*(?:batch\.prompt\b|evidenceRecords|source\.content)/i);
});

test('Host step logs the model used by every attempt', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /parseModelAttemptDiagnostic, parseAgyErrorDiagnostic/);
  assert.match(host, /const modelAttempt = parseModelAttemptDiagnostic\(line\)/);
  assert.match(host, /parseTerminalModelDiagnostic/);
  assert.match(host, /if \(!diagnostic && !agy && !modelAttempt && !quotaPool && !terminalModel\) return;/);
  assert.match(host, /console\.error\(line\)/);
  assert.doesNotMatch(host, /HOST_MODEL_ATTEMPT=/);
});

test('unapproved terminal skip records only a fixed status in the routing summary', () => {
  const host = step('Run Antigravity review host');
  const finalize = step('Finalize routing audit');
  assert.match(host, /parseTerminalModelDiagnostic/);
  assert.match(host, /const terminalModel = parseTerminalModelDiagnostic\(line\)/);
  assert.match(host, /if \(!diagnostic && !agy && !modelAttempt && !quotaPool && !terminalModel\) return;/);
  assert.match(host, /TERMINAL_MODEL_STATUS=' \+ terminalModel\.reason/);
  assert.match(finalize, /process\.env\.TERMINAL_MODEL_STATUS \?\? null/);
});

test('failed Host review logs one fixed summary from observed facts', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /formatOcrReviewFailureSummary/);
  assert.match(host, /let rateLimitExhausted = false;/);
  assert.match(host, /let rateLimitBatchStopped = false;/);
  assert.match(host, /let terminalModelSkipped = false;/);
  assert.match(host, /onRateLimitExhausted: \(\{ remainingBatches \}\) => \{\s*rateLimitExhausted = true;\s*if \(remainingBatches > 0\) \{\s*rateLimitBatchStopped = true;\s*try \{ fs\.appendFileSync\(process\.env\.GITHUB_ENV, 'RATE_LIMIT_BATCH_STOPPED=true\\n'\); \} catch \{\}\s*\}/);
  assert.match(host, /if \(terminalModel\) \{\s*terminalModelSkipped = true;\s*fs\.appendFileSync\(process\.env\.GITHUB_ENV, 'TERMINAL_MODEL_STATUS=' \+ terminalModel\.reason \+ '\\n'\);/);
  assert.match(host, /const failureSummary = formatOcrReviewFailureSummary\(\{\s*status: result\.status,\s*rateLimitExhausted,\s*rateLimitBatchStopped,\s*terminalModelSkipped,\s*coverageIncomplete: result\.message === 'BATCH_REVIEW_INCOMPLETE',\s*\}\);\s*if \(failureSummary\) console\.error\(failureSummary\);/);
});

test('off-mode attempt logging gets trusted IDs from the optional model catalog', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /let catalog = null;/);
  assert.match(host, /loadReviewModelCatalogForDiagnosticsFromEnv/);
  assert.match(host, /const loadedCatalog = routingEnabled\s*\?\s*loadReviewModelCatalogFromEnv\(process\.env\)\s*:\s*loadReviewModelCatalogForDiagnosticsFromEnv\(process\.env\)/);
  assert.match(host, /if \(routingEnabled\) throw error/);
  assert.match(host, /modelCatalog: options\.modelCatalog \?\? catalog/);
});

test('shadow fallback requires startup approval and handles absent prepared route best-effort', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /if:.*!cancelled\(\)/);
  assert.match(host, /if:.*steps\.target\.outputs\.internal == 'true'.*\(env\.DECISION_ROUTING_MODE == 'off' \|\| steps\.routing-start\.outputs\.ROUTING_START_AUTHORIZED == 'true'\)/);
  assert.match(host, /if \(!fs\.existsSync\(routePath\)\) return null/);
  assert.match(host, /writeOutput: value => fs\.appendFileSync\(process\.env\.GITHUB_OUTPUT/);
  assert.doesNotMatch(host, /result\.message === 'NO_SELECTED_REVIEW_ROUTE'/);
  assert.match(routingReview, /if \(writeOutput\) await writeOutput\('ROUTE_GUARD_FAILED=true'\)/);
  assert.match(routingReview, /if \(mode !== 'shadow'\) denied\('NO_SELECTED_REVIEW_ROUTE'\)/);
  assert.match(routingReview, /return runAuthorizedHost\(\{ \.\.\.legacy, routingMode: 'shadow' \}\)/);
  assert.match(step('Resolve fixed review threads'), /ROUTE_GUARD_FAILED/);
  assert.match(step('Post review comments'), /ROUTE_GUARD_FAILED/);
  assert.match(step('Post review comments'), /DECISION_ROUTING_MODE == 'off'.*DECISION_ROUTING_MODE == 'shadow'/);
  assert.match(step('Update Check Run completed'), /if:.*always\(\)/);
  assert.doesNotMatch(step('Update Check Run completed'), /ROUTING_START_AUTHORIZED != 'true'/);
});

test('routing validator dependencies are installed before authorization and context preparation', () => {
  const install = step('Install routing validator dependencies');
  const command = 'npm ci --prefix self-repo/.github/workflows --ignore-scripts';
  assert.ok(install.includes(command));
  assert.ok(install.includes("env.DECISION_ROUTING_MODE != 'off'"));
  assert.ok(install.includes("env.DECISION_LLM_ENABLED == 'true'"));
  const installIndex = workflow.indexOf('- name: Install routing validator dependencies');
  assert.ok(installIndex >= 0);
  assert.ok(installIndex < workflow.indexOf('- name: Authorize routing start'));
  assert.ok(installIndex < workflow.indexOf('- name: Prepare trusted review context'));
  assert.equal(workflow.split(command).length - 1, 1);
  assert.doesNotMatch(step('Prepare dynamic routing'), /npm ci/);
});

test('non-off startup requires positive authorization and shadow does not ignore failure', () => {
  assert.match(step('Prepare dynamic routing'), /ROUTING_START_AUTHORIZED == 'true'/);
  assert.match(step('Run Antigravity review host'), /ROUTING_START_AUTHORIZED == 'true'/);
  assert.doesNotMatch(step('Authorize routing start'), /continue-on-error/);
  assert.match(step('Prepare dynamic routing'), /continue-on-error: \$\{\{ env\.DECISION_ROUTING_MODE == 'shadow' \}\}/);
});

test('routing review startup hashes the decision egress policy for authorization', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /const policyPath = '\.\/self-repo\/\.github\/workflows\/config\/decision-egress-policy\.json'/);
  assert.match(host, /policySha256: hashFile\(policyPath\)/);
});

test('routing evidence upload requires fresh upload authorization', () => {
  assert.match(step('Reauthorize routing audit upload'), /AUTHORIZED=\$\{authorized\}/);
  assert.match(step('Reauthorize routing audit upload'), /output\(authorized \? 'true' : 'false'\)/);
  assert.match(step('Upload routing audit'), /reauthorize-upload\.outputs\.AUTHORIZED == 'true'/);
  assert.doesNotMatch(step('Upload routing audit'), /execution-context\.json/);
  assert.match(step('Reauthorize routing audit upload'), /SHADOW_AUDIT_UNAVAILABLE=true/);
  assert.match(step('Reauthorize routing audit upload'), /SHADOW_AUDIT_UNAVAILABLE/);
  assert.match(step('Upload routing audit'), /SHADOW_AUDIT_UNAVAILABLE != 'true'/);
  assert.match(step('Upload routing audit'), /continue-on-error: true/);
  assert.match(step('Upload routing audit'), /\$\{\{ runner\.temp \}\}\/ocr-routing\/review-model-catalog\.json/);
  assert.match(step('Upload routing audit'), /\$\{\{ runner\.temp \}\}\/ocr-routing\/route-explanation\.json/);
});

test('independent terminal proof requires an explicitly configured owner model and is shared by audit and upload checks', () => {
  const jobHeader = workflow.split('    steps:')[0];
  assert.match(jobHeader, /OCR_LLM_MODEL:\s*\$\{\{\s*vars\.OCR_LLM_MODEL\s*\|\|\s*'gemini-3\.8-flash-medium'\s*\}\}/);
  assert.match(jobHeader, /OCR_LLM_MODEL_EXPLICITLY_CONFIGURED:\s*\$\{\{\s*vars\.OCR_LLM_MODEL\s*!=\s*''\s*\}\}/);
  assert.match(routingReview, /ownerConfigurationExplicitlyConfigured:\s*env\.OCR_LLM_MODEL_EXPLICITLY_CONFIGURED\s*===\s*'true'/);

  for (const name of ['Finalize routing audit', 'Reauthorize routing audit upload']) {
    const body = step(name);
    assert.match(body, /readAttemptedTerminalAuthorization/);
    assert.match(body, /ownerConfigurationExplicitlyConfigured:\s*process\.env\.OCR_LLM_MODEL_EXPLICITLY_CONFIGURED\s*===\s*'true'/);
  }
  assert.match(step('Finalize routing audit'), /auditBundle\s*=\s*\{\s*\.\.\.auditBundle,\s*terminalAuthorization:\s*proof\s*\}/);
  assert.match(step('Reauthorize routing audit upload'), /auditBundle\s*=\s*\{\s*\.\.\.auditBundle,\s*terminalAuthorization:\s*proof\s*\}/);
  assert.match(step('Upload routing audit'), /\$\{\{ runner\.temp \}\}\/ocr-routing\/terminal-authorization\.json/);
});

test('global-opt-in finalization skips terminal proof loading when no model was needed', () => {
  const finalizer = step('Finalize routing audit');
  assert.match(finalizer, /needsModel:\s*\(runBinding\.mode === 'enforce' \|\| offModeRouting\) && decision\.reviewable_file_count > 0/);
  assert.match(finalizer, /if\s*\(runBinding\.mode === 'off' && runBinding\.decisionLlmEnabled && trustedInputs\.needsModel\)/);
});

test('enforce routing gate revalidates context and startup authorization before eligibility', () => {
  const gate = step('Evaluate routing publish eligibility');
  assert.match(gate, /revalidateRoutingExecutionContext/);
  assert.match(gate, /startupAuthorization/);
  const revalidateIndex = gate.indexOf('const revalidated = revalidateRoutingExecutionContext');
  const eligibilityIndex = gate.indexOf('const gate = evaluatePublishEligibility');
  assert.notEqual(revalidateIndex, -1, 'routing context must be revalidated');
  assert.notEqual(eligibilityIndex, -1, 'publish eligibility must be evaluated');
  assert.ok(revalidateIndex < eligibilityIndex, 'context must be revalidated before eligibility');
  assert.match(gate, /startupAuthorization: revalidated\.startupAuthorization,[\s\S]*mode: 'enforce'/);
});

test('routing upload reauthorization validates empty-review results and binding-scoped certification', () => {
  const upload = step('Reauthorize routing audit upload');
  assert.match(upload, /validateReauthorizedRoutingAttempts/);
  assert.match(upload, /reviewResult\??\.status/);
  assert.match(upload, /decision\.reviewable_file_count/);
  assert.match(upload, /binding/);
});

test('finalizer binds validated-result step output to current raw bytes', () => {
  const finalizer = step('Finalize routing audit');
  assert.match(finalizer, /VALIDATED_RESULT_SHA256:\s*\$\{\{\s*steps\.validate-review\.outputs\.RESULT_SHA256\s*\}\}/);
  assert.match(finalizer, /verifyValidatedResultEvidence/);
  assert.match(finalizer, /validatedResultSha256:\s*process\.env\.VALIDATED_RESULT_SHA256/);
  assert.match(finalizer, /validation:\s*\{\s*status:\s*resultEvidence\.reviewValidationStatus\s*\}/);
  assert.match(finalizer, /resultSha256:\s*resultEvidence\.resultSha256/);
});

test('audit finalizer logs only normalized stage and code without relaxing fail-closed', () => {
  const finalizer = step('Finalize routing audit');
  for (const stage of ['LOAD_INPUTS', 'VALIDATE_RESULT', 'REFRESH_AUTHORITY',
    'REVALIDATE_CONTEXT', 'FINALIZE_RECORD', 'WRITE_AUDIT', 'LOG_SUMMARY']) {
    assert.ok(finalizer.includes(stage), `missing audit stage ${stage}`);
  }
  assert.match(finalizer, /formatRoutingAuditDiagnostic/);
  assert.match(finalizer, /formatDiagnostic\(\{ stage: auditStage, error \}\)/);
  assert.match(finalizer, /ROUTING_AUDIT_DIAGNOSTIC code=UNKNOWN stage=LOAD_INPUTS reason=OTHER/);
  assert.match(finalizer, /console\.error\('ROUTING_AUDIT_MISSING'\)/);
  assert.match(finalizer, /process\.exitCode = 1/);
  assert.doesNotMatch(finalizer, /console\.error\(error\)|console\.error\(error\?\.message\)/);
  assert.match(finalizer, /revalidateRoutingExecutionContext/);
  assert.match(finalizer, /writeRoutingAudit/);
});

test('enforce has one publish boundary and legacy posting is off or shadow only', () => {
  const enforcePublishers = workflow.match(/publish-routing-review\.mjs/g) ?? [];
  assert.equal(enforcePublishers.length, 1);
  assert.match(step('Post review comments'), /DECISION_ROUTING_MODE == 'off'.*DECISION_ROUTING_MODE == 'shadow'/);
  assert.doesNotMatch(step('Post review comments'), /DECISION_ROUTING_MODE == 'enforce'/);
  assert.match(step('Publish enforce review'), /publish-routing-review\.mjs/);
  assert.match(step('Publish enforce review'), /postReview,/);
  assert.doesNotMatch(step('Publish enforce review'), /PUBLISHED=true|postReview: async \(\) => 0/);
  assert.match(step('Publish enforce review'), /post-ocr-comments\.mjs/);
  const publisher = step('Publish enforce review');
  assert.match(publisher, /policySha256:/);
  assert.match(publisher, /loadReviewModelCatalogFromEnv\(process\.env\)/);
  assert.match(publisher, /catalogSha256[,}]/);
  assert.match(publisher, /sourceManifestSha256[,}]/);
  assert.match(publisher, /centralRepoId:/);
  assert.match(publisher, /centralRepoFullName:/);
});

test('always-run mutations are guarded by authorized startup', () => {
  for (const name of ['Resolve fixed review threads', 'Finalize routing audit', 'Reauthorize routing audit upload', 'Upload routing audit', 'Post review comments', 'Publish enforce review']) {
    const ifCondition = condition(name);
    if (/always\(\)/.test(ifCondition)) assert.match(ifCondition, /ROUTING_START_AUTHORIZED == 'true'/, `${name} must require successful startup`);
  }
  const checkUpdate = condition('Update Check Run completed');
  const debugUpload = condition('Upload result artifacts');
  assert.match(checkUpdate, /always\(\)/);
  assert.match(debugUpload, /always\(\)/);
  for (const [name, ifCondition] of [['Check Run completion', checkUpdate], ['result artifact upload', debugUpload]]) {
    assert.doesNotMatch(ifCondition, /ROUTING_START_AUTHORIZED\s*==\s*'true'|PUBLISH_AUTHORIZED\s*==\s*'true'/,
      `${name} must run independently of authorization success`);
  }
});

test('certified review job disables native CLI auto-update for all steps', () => {
  const jobHeader = workflow.split('    steps:')[0];
  const jobEnv = jobHeader.split('    env:')[1] ?? '';
  assert.ok(jobHeader.includes('run-ocr-review:'));
  assert.ok(jobEnv.includes("AGY_CLI_DISABLE_AUTO_UPDATE: 'true'"));
  assert.equal((workflow.match(/AGY_CLI_DISABLE_AUTO_UPDATE:/g) ?? []).length, 1);
  assert.doesNotMatch(jobEnv, /AGY_CLI_DISABLE_AUTO_UPDATE: '(?:1|false)'/);
  assert.match(step('Install pinned review tools'), /AGY_VERSION_CERTIFICATION_MISMATCH/);
  assert.match(step('Finalize routing audit'), /revalidateRoutingExecutionContext/);
});

test('review workflow pins agy 1.5.8 to the observed immutable CLI inventory', () => {
  const installStep = step('Install pinned review tools');
  const inventory = JSON.parse(fs.readFileSync(new URL('../config/routing-evidence/pro-cli-inventory-20261113.json', import.meta.url), 'utf8'));
  assert.equal(inventory.cli_version, '1.5.8');
  assert.match(installStep, /AGY_VERSION: '1\.5\.8'/);
  assert.match(installStep, /AGY_ARCHIVE_SHA256: '905d4accfbd61bc00bee84bfaf24c59b85d334cabd786cf99237b66cfe06ab98'/);
  assert.ok(installStep.includes("AGY_BINARY_SHA256: '" + inventory.cli_binary_sha256 + "'"));
  assert.match(installStep, /releases\/download\/\$\{AGY_VERSION\}\/agy_cli_linux_x64\.tar\.gz/);
  assert.match(installStep, /AGY_VERSION_CERTIFICATION_MISMATCH/);
  assert.match(installStep, /install-certified-agy\.sh/);
  assert.doesNotMatch(installStep, /cli\/install\.sh|releases\/latest|AGY_VERSION: '1\.5\.1'/);
});

test('certified CLI installer verifies both digests and refuses malformed or mismatched artifacts', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'agy-install-test-'));
  const script = fileURLToPath(new URL('./install-certified-agy.sh', import.meta.url));
  const home = join(root, 'home');
  const payloadDir = join(root, 'payload');
  const destination = join(home, '.local/bin/agy');
  const archive = join(root, 'agy.tar.gz');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const payload = Buffer.from('#!/bin/sh\necho fixture\n');
  const run = (archiveDigest, binaryDigest, archivePath = archive) => spawnSync('bash', [
    script, archivePath, archiveDigest, binaryDigest, destination,
  ], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  try {
    fs.mkdirSync(payloadDir);
    fs.writeFileSync(join(payloadDir, 'antigravity'), payload);
    const tar = spawnSync('tar', ['-czf', archive, '-C', payloadDir, 'antigravity'], { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr);
    const archiveDigest = digest(fs.readFileSync(archive));
    const binaryDigest = digest(payload);
    const success = run(archiveDigest, binaryDigest);
    assert.equal(success.status, 0, success.stderr);
    assert.deepEqual(fs.readFileSync(destination), payload);
    assert.ok((fs.statSync(destination).mode & 0o111) !== 0);

    fs.rmSync(destination);
    const wrongArchive = run('0'.repeat(64), binaryDigest);
    assert.notEqual(wrongArchive.status, 0);
    assert.match(wrongArchive.stderr, /AGY_ARCHIVE_DIGEST_MISMATCH/);
    assert.equal(fs.existsSync(destination), false);

    const wrongBinary = run(archiveDigest, '0'.repeat(64));
    assert.notEqual(wrongBinary.status, 0);
    assert.match(wrongBinary.stderr, /AGY_BINARY_DIGEST_MISMATCH/);
    assert.equal(fs.existsSync(destination), false);

    const legacy = join(root, 'legacy.tar.gz');
    fs.writeFileSync(join(payloadDir, 'agy'), payload);
    const legacyTar = spawnSync('tar', ['-czf', legacy, '-C', payloadDir, 'agy'], { encoding: 'utf8' });
    assert.equal(legacyTar.status, 0, legacyTar.stderr);
    const rejectLegacy = run(digest(fs.readFileSync(legacy)), binaryDigest, legacy);
    assert.notEqual(rejectLegacy.status, 0);
    assert.match(rejectLegacy.stderr, /AGY_ARCHIVE_STRUCTURE_INVALID/);
    assert.equal(fs.existsSync(destination), false);

    fs.mkdirSync(join(payloadDir, 'extra'));
    fs.writeFileSync(join(payloadDir, 'extra/antigravity'), payload);
    const ambiguous = join(root, 'ambiguous.tar.gz');
    const doubleTar = spawnSync('tar', ['-czf', ambiguous, '-C', payloadDir, 'antigravity', 'extra/antigravity'], { encoding: 'utf8' });
    assert.equal(doubleTar.status, 0, doubleTar.stderr);
    const reject = run(digest(fs.readFileSync(ambiguous)), binaryDigest, ambiguous);
    assert.notEqual(reject.status, 0);
    assert.match(reject.stderr, /AGY_ARCHIVE_STRUCTURE_INVALID/);
    assert.equal(fs.existsSync(destination), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workflow fixes B/M/H and the trusted rule digest before preview, then validates selection before context', () => {
  const identity = step('Resolve immutable review snapshots');
  const preview = step('Validate deterministic review selection');
  const context = step('Prepare trusted review context');
  const identityIndex = workflow.indexOf('- name: Resolve immutable review snapshots');
  const previewIndex = workflow.indexOf('- name: Validate deterministic review selection');
  const contextIndex = workflow.indexOf('- name: Prepare trusted review context');

  assert.ok(identityIndex >= 0, 'immutable snapshot resolution step must exist');
  assert.ok(identityIndex < previewIndex && previewIndex < contextIndex);
  assert.match(identity, /resolveReviewSnapshots/);
  assert.match(identity, /ruleDigest/);
  assert.match(preview, /--from "\$BASE_TIP_SHA"/);
  assert.match(preview, /--to "\$HEAD_SHA"/);
  assert.match(preview, /readChangedFiles/);
  assert.match(preview, /validateBoundPreview/);
  assert.match(context, /OCR_SNAPSHOTS_PATH/);
  assert.match(context, /OCR_SELECTION_PATH/);
});
