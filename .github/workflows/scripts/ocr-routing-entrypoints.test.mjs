import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, test } from 'node:test';
import { createRoutingDecisionRecord, createRoutingLogSummary, finalizeRoutingAudit as finalizeRoutingAuditCore, validateRoutingAudit, validateRoutingDecisionRecord, verifyValidatedResultEvidence, validateRoutingAttempts, validateReauthorizedRoutingAttempts, assertAuditProtocol } from './ocr-routing-audit.mjs';
import { publishRoutingReview } from './publish-routing-review.mjs';
import { runRoutingReview } from './run-routing-review.mjs';
import { serializeReviewExecutionBinding, readReviewExecutionConcurrency } from './ocr-run-binding.mjs';
import { evaluatePublishEligibility } from './evaluate-routing-publish.mjs';
import * as checkRun from './update-check-run.mjs';
import { authorizeRoutingStart } from './authorize-routing-start.mjs';
import { classifyHostInitializationError, createHostFailureDiagnosticCollector, selectRepresentativeBatchFailure, parseAuditDiagnostic, parseHostDiagnostic, parseModelAttemptDiagnostic, parseAgyErrorDiagnostic, parseTerminalModelDiagnostic, formatOcrReviewFailureSummary, publicFailureDiagnosticFromEnv, safeHostFailureCode } from './ocr-public-failure.mjs';
import { parseReviewDiff, validateDiffCoverage } from './ocr-diff-files.mjs';
import { validatePromptBudget, DEFAULT_MAX_PROMPT_BYTES } from './ocr-prompt-budget.mjs';
import { buildBatchEvidence } from './ocr-structural-context.mjs';
import { preparePhaseACompilation, phaseAAttemptOptions } from './ocr-phase-a-workflow.mjs';
import { canonicalizeReviewModelCatalog, reviewModelCatalogSha256 } from './review-model-catalog-source.mjs';

const finalizeRoutingAudit = input => finalizeRoutingAuditCore({ resultSha256: 'a'.repeat(64), ...input });

const workflow = fs.readFileSync(new URL('../ocr-engine.yml', import.meta.url), 'utf8');
const step = name => workflow.split(`- name: ${name}\n`)[1]?.split('\n      - name:')[0] ?? '';
const temporaryDirectories = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
const binding = { workflowRunId: '123', runAttempt: 1, headSha: 'a'.repeat(40), mode: 'enforce' };
const route = { schema_version: '1', workflow_run_id: '123', run_attempt: 1, head_sha: binding.headSha,
  effective_mode: 'enforce', decision_llm_enabled: false, reviewable_file_count: 1, selected_model_id: 'primary', fallback_models: [], selected_strategy: 'deep' };
const catalog = { models: [{ model_id: 'primary', certification_status: 'certified', capability_tier: 'deep' }],
  strategies: { deep: { preferred_model_id: 'primary' } } };
const bundle = { catalog, evidence: { cli_available_models: ['primary'] } };
const event = fields => ({ schema_version: '1', run_attempt_id: 'b'.repeat(32), attempt_index: 1,
  event: 'attempt_started', model: 'primary', result: null, timestamp: '2026-10-22T00:00:00.000Z',
  duration_ms: null, host_status: null, ...fields });
const attempts = [event({}), event({ event: 'attempt_completed', result: 'host_validated_success', duration_ms: 1 }),
  event({ event: 'host_completed', attempt_index: null, model: null, host_status: 'success' })];

async function execute(name, imports, env = {}) {
  const body = step(name).match(/node --input-type=module - <<'EOF'\n([\s\S]*?)\n          EOF/)?.[1];
  assert.ok(body, `${name} must have an executable Node entrypoint`);
  const code = body.replace(/^          /gm, '')
    .replace(/^import (.+?) from '([^']+)';$/gm, (_, names, source) =>
      `const ${names.startsWith('{') ? names.replace(/ as /g, ': ') : `{ default: ${names} }`} = await imports('${source}');`)
    .replace(/\bimport\(/g, 'imports(');
  const declaredEnv = name === 'Reauthorize routing audit upload'
    ? Object.fromEntries([...step(name).matchAll(/^          ([A-Z][A-Z0-9_]*): ([^$\n]+)$/gm)]
      .map(([, key, value]) => [key, value]))
    : {};
  const process = { env: { ...env, ...declaredEnv }, exitCode: 0, cwd: () => '.' };
  process.logs = [];
  const console = {
    error: (...values) => process.logs.push(values.join(' ')),
    log: (...values) => process.logs.push(values.join(' ')),
  };
  await new (Object.getPrototypeOf(async function () {}).constructor)('imports', 'process', 'console', code)(imports, process, console);
  return process;
}

function fixture(count = 1, { mode = 'enforce', decisionLlmEnabled = false, reviewModelRoutingEnabled = false } = {}) {
  const runBinding = { ...binding, mode, decisionLlmEnabled, reviewModelRoutingEnabled };
  const decision = createRoutingDecisionRecord({ runBinding,
    features: { classification_status: 'unclassified_code', risk_floor: 'deep', reviewable_file_count: count },
    decision: {}, egressStatus: 'denied', route: { proposedStrategy: null, selectedStrategy: count ? 'deep' : null,
      routeSource: count ? 'deterministic_fallback' : 'not_requested', decisionStatus: 'not_requested' },
    policyVersions: { policyVersion: '1', modelCatalogVersion: '1' } });
  const files = new Map([
    ['/run/ocr-routing/decision.json', JSON.stringify(decision)],
    ['/run/ocr-routing/attempts.ndjson', count ? attempts.map(JSON.stringify).join('\n') + '\n' : ''],
    ['/run/ocr-routing-state.json', JSON.stringify({ review_scope_gap: false, features_incomplete: false })],
    ['/tmp/ocr-result.json', JSON.stringify({ status: count ? 'success' : 'skipped' })],
    ['/run/ocr-review-context.json', JSON.stringify({
      base_ref: 'main',
      commit_sha: binding.headSha,
      reviewable_files: [{ path: 'src/a.js', status: 'modified' }],
      excluded_files: [],
      rules: { schema_version: '1', groups: [] },
      diff: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new',
    })],
    ['/run/ocr-internal-context.json', JSON.stringify({
      snapshots: { baseTipSha: 'd'.repeat(40), mergeBaseSha: 'b'.repeat(40), headSha: binding.headSha },
    })],
    ['/run/structural-context.json', JSON.stringify({ cleanupComplete: true, evidenceRecords: [] })],
    ['/run/ocr-routing-execution-context.json', '{}'],
    ['/run/ocr-routing/review-model-catalog.json', canonicalizeReviewModelCatalog(catalog)],
  ]);
  const prompt = 'Review pull request #1 using only the supplied batch.';
  const batch = {
    id: `batch-001-${'1'.repeat(16)}`,
    files: ['src/a.js'],
    recordIds: ['record-a'],
    prompt,
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    promptSha256: crypto.createHash('sha256').update(prompt, 'utf8').digest('hex'),
  };
  const resultBytes = Buffer.from(files.get('/tmp/ocr-result.json'));
  const resultDirectory = fs.mkdtempSync(path.join(tmpdir(), 'ocr-entrypoint-result-'));
  temporaryDirectories.push(resultDirectory);
  const resultPath = path.join(resultDirectory, 'ocr-result.json');
  fs.writeFileSync(resultPath, resultBytes);
  const outputs = [];
  const hostInputs = [];
  const fakeFs = { readFileSync: file => {
    if (file === resultPath) return Buffer.from(files.get('/tmp/ocr-result.json'));
    if (files.has(file)) return file === '/tmp/ocr-result.json' ? Buffer.from(files.get(file)) : files.get(file);
    if (file.includes('review-model-quota-pools.json')) return JSON.stringify({ schema_version: '1', pools: [] });
    if (file.includes('review-model-catalog.json')) return JSON.stringify(catalog);
    if (file.includes('review-certification-index.json')) return '{}';
    if (file.includes('review-risk-policy.json')) return '{}';
    if (file.includes('decision-egress-policy.json')) return JSON.stringify({ destination: 'openrouter-decisions', policy_version: '1',
      approval_reference_format: 'OWNER-<approval-id>', allowed_repositories: [] });
    throw new Error(`unexpected read: ${file}`);
  }, existsSync: file => files.has(file), lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
  appendFileSync: (_file, value) => outputs.push(value),
  writeFileSync: (file, value) => files.set(file, value) };
  const selected = { ...route, effective_mode: mode, decision_llm_enabled: decisionLlmEnabled,
    reviewable_file_count: count, selected_model_id: count ? 'primary' : null, selected_strategy: count ? 'deep' : null };
  files.set('/run/ocr-routing/final.json', JSON.stringify(finalizeRoutingAudit({ decision,
    attempts: count ? attempts : [], reviewResult: { status: count ? 'success' : 'skipped' },
    validation: { status: 'passed' }, headCheck: { status: 'passed' }, runBinding,
    policy: { repoId: 7, repo: 'owner/repo', prNumber: 1, review_scope_gap: false, features_incomplete: false,
      selectedReviewModel: selected.selected_model_id }, catalog, selectedRoute: selected, certifiedBundle: bundle,
    runTemp: '/run', resultSha256: crypto.createHash('sha256').update(resultBytes).digest('hex'), fs: fakeFs })));
  const env = { RUNNER_TEMP: '/run', GITHUB_OUTPUT: '/out', GITHUB_ENV: '/env', DECISION_ROUTING_MODE: mode,
    DECISION_LLM_ENABLED: String(decisionLlmEnabled), REVIEW_MODEL_ROUTING_ENABLED: String(reviewModelRoutingEnabled), COMMIT_SHA: binding.headSha,
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'central/repo',
    TARGET_REPO: 'owner/repo', PR_NUMBER: '1', GITHUB_TOKEN: 'target-test', CENTRAL_GITHUB_TOKEN: 'central-test',
    REVIEW_EXECUTION_BINDING: serializeReviewExecutionBinding(runBinding, 1),
    OCR_REVIEW_MODEL_CATALOG_JSON: JSON.stringify(catalog),
    OCR_REVIEW_MODEL_CATALOG_SHA256: reviewModelCatalogSha256(catalog),
    VALIDATION_STATUS: 'passed', HEAD_STATUS: 'passed', DELIVERY_OUTCOME: 'success', ARTIFACT_ID: 'artifact', CHECK_RUN_ID: '1',
    VALIDATED_RESULT_SHA256: crypto.createHash('sha256').update(resultBytes).digest('hex'),
    OCR_RESULT_PATH: resultPath };
  const calls = [];
  const revalidate = () => ({ startupAuthorization: { authorized: true, approvalRefs: [] }, certifiedBundle: count ? bundle : null });
  const authority = async input => {
    assert.equal(input.protectedRef, 'master');
    assert.equal(typeof input.fetchImpl, 'function');
    assert.ok(Number.isFinite(Date.parse(input.now)));
    assert.equal(input.token, 'central-test');
    calls.push('authority');
    return { registry: {}, operationalDossiers: {} };
  };
  const modules = {
    'node:fs': { default: fakeFs }, 'node:crypto': crypto, 'node:path': path,
    'run-routing-review.mjs': { runRoutingReview },
    'antigravity-host.mjs': {
      resolveBatchLimits: () => ({ maxDiffChars: 20_000, maxFilesPerBatch: 10 }),
      runHost: async options => {
        hostInputs.push(options);
        const modelId = options.model ?? 'offline-mock';
        const allowed = typeof options.authorizePhaseAAttempt === 'function'
          ? await options.authorizePhaseAAttempt({
            ...options.phaseAAttempt,
            mode: options.routingMode ?? 'off',
            modelId,
            now: '2026-12-04T00:00:00.000Z',
          })
          : options.routingMode === 'off';
        options.onPhaseAAttemptReceipt?.({
          attemptIndex: 1,
          modelId,
          status: allowed ? 'success' : 'denied',
        });
        return allowed
          ? { status: 'success', coverage: 1, findings: [], message: '' }
          : { status: 'failed', coverage: 0, findings: [], message: 'PHASE_A_ATTEMPT_DENIED' };
      },
    },
    'node:child_process': { execFileSync: (command, args) => command === 'gh'
      ? args.includes('--jq') ? '7' : JSON.stringify({ id: 7, full_name: args[1].slice(6) }) : '' },
    'prepare-review-routing.mjs': { createRunBindingFromEnv: () => runBinding, readSelectedReviewRoute: () => selected },
    'ocr-run-binding.mjs': { createRunBindingFromEnv: env => ({ ...binding, mode: env.DECISION_ROUTING_MODE,
      decisionLlmEnabled: env.DECISION_LLM_ENABLED === 'true',
      reviewModelRoutingEnabled: env.REVIEW_MODEL_ROUTING_ENABLED === 'true' }), serializeReviewExecutionBinding, readReviewExecutionConcurrency },
    'routing-authorization.mjs': { fetchCurrentRoutingAuthorization: authority, hashRoutingSourceManifest: () => `sha256:${'d'.repeat(64)}` },
    'routing-execution-context.mjs': { readRoutingExecutionContext: () => ({}), revalidateRoutingExecutionContext: revalidate },
    'load-review-certification.mjs': { createRoutingEvidenceReader: () => () => Buffer.from('evidence'),
      readInstalledCliIdentity: () => ({ binarySha256: 'e'.repeat(64) }) },
    'review-model-catalog-source.mjs': {
      loadReviewModelCatalogFromEnv: input => ({
        catalog: JSON.parse(input.OCR_REVIEW_MODEL_CATALOG_JSON),
        catalogSha256: input.OCR_REVIEW_MODEL_CATALOG_SHA256,
      }),
      canonicalizeReviewModelCatalog,
      reviewModelCatalogSha256,
    },
    'review-model-catalog-metadata.mjs': {
      loadReviewModelCatalogForDiagnosticsFromEnv: input => ({
        catalog: { models: JSON.parse(input.OCR_REVIEW_MODEL_CATALOG_JSON).models.map(({ model_id }) => ({ model_id })) },
        catalogSha256: input.OCR_REVIEW_MODEL_CATALOG_SHA256,
      }),
    },
    'ocr-public-failure.mjs': { classifyHostInitializationError, createHostFailureDiagnosticCollector, selectRepresentativeBatchFailure,
      parseAuditDiagnostic, parseHostDiagnostic, parseModelAttemptDiagnostic, parseAgyErrorDiagnostic,
      parseQuotaPoolDiagnostic: () => null,
      parseTerminalModelDiagnostic, formatOcrReviewFailureSummary, safeHostFailureCode },
    'review-quota-pools.mjs': {
      parseQuotaPoolConfig: config => config,
      createQuotaPoolState: () => ({
        evaluate: () => ({ blocked: false, recoveryProbe: false, reason: 'available', marks: 0, expiresInMs: null }),
        observeRateLimited: () => ({ marks: 1, expiresInMs: 300_000 }),
        observeSuccess: () => ({ cleared: false, marks: 0 }),
        observeOtherFailure: () => ({ cleared: false, marks: 0 }),
        diagnosticIdentity: () => ({ poolId: 'unavailable', modelId: 'unavailable' }),
      }),
      resolvePoolTtlMs: () => 300_000,
    },
    'ocr-diff-files.mjs': { parseReviewDiff, validateDiffCoverage },
    'ocr-prompt-budget.mjs': { validatePromptBudget, DEFAULT_MAX_PROMPT_BYTES },
    'ocr-structural-context.mjs': { buildBatchEvidence },
    'ocr-phase-a-workflow.mjs': {
      preparePhaseACompilation,
      preparePhaseAHostReview: input => {
        const phaseACompilation = preparePhaseACompilation(input);
        const evidence = phaseACompilation.evidence;
        const { compileReviewBatches, validateBatchPlan } = modules['ocr-review-context-compiler.mjs'];
        const compiledPlan = compileReviewBatches({
          context: input.context,
          evidence,
          limits: input.limits,
          prNumber: input.prNumber,
        });
        const planValidation = validateBatchPlan({
          context: input.context,
          batches: compiledPlan.batches,
          evidence,
          limits: input.limits,
          prNumber: input.prNumber,
        });
        return { phaseACompilation, evidence, compiledPlan, planValidation };
      },
      phaseAAttemptOptions,
    },
    'evaluate-routing-publish.mjs': { evaluatePublishEligibility },
    'update-check-run.mjs': checkRun,
    'ocr-routing-audit.mjs': { createRoutingLogSummary, finalizeRoutingAudit: input => finalizeRoutingAudit({ ...input, fs: fakeFs }), verifyValidatedResultEvidence,
      createAttemptRecorder: () => ({ seal() {} }),
      writeRoutingAudit: ({ record }) => files.set('/run/ocr-routing/final.json', JSON.stringify(record)),
      validateRoutingDecisionRecord, validateRoutingAudit, validateRoutingAttempts, validateReauthorizedRoutingAttempts, assertAuditProtocol },
    'ocr-review-context-compiler.mjs': {
      compileReviewBatches: () => ({ batches: [batch], coverage: { complete: true }, diagnostics: [] }),
      validateBatchPlan: () => ({ complete: true }),
    },
    'run-batched-review.mjs': {
      resolveReviewConcurrency: () => 1,
      runBatchedReview: async ({ batches, invokeBatch, onExecutionReceipt, writeResult }) => {
        let result;
        for (let index = 0; index < batches.length; index += 1) {
          const current = batches[index];
          result = await invokeBatch(current, index, { recordAttempt() {} });
          onExecutionReceipt({
            batchId: current.id,
            recordIds: [...current.recordIds],
            promptSha256: current.promptSha256,
            attempts: [],
            status: result?.status === 'success' ? 'success' : 'failed',
          });
        }
        result ??= { status: 'skipped', coverage: 0, findings: [], message: 'REVIEW_SKIPPED_NO_REVIEWABLE_FILES' };
        await writeResult(result);
        return result;
      },
    },
    'ocr-phase-a-attempt-gate.mjs': { authorizePhaseAAttempt: async () => false },
    'publish-routing-review.mjs': { publishRoutingReview: async input => {
      const runTemp = fs.mkdtempSync(path.join(tmpdir(), 'workflow-publisher-'));
      try {
        fs.mkdirSync(path.join(runTemp, 'ocr-routing'));
        fs.writeFileSync(path.join(runTemp, 'ocr-routing/decision.json'), JSON.stringify(decision));
        return await publishRoutingReview({ ...input, runTemp,
          readExecutionContext: () => ({}), fetchAuthorization: authority, revalidateExecutionContext: revalidate,
          evaluateGate: () => ({ authorized: true }), checkHead: modules['check-pr-head.mjs'].fetchCurrentHead,
          readCliIdentity: () => ({ binarySha256: undefined }) });
      } finally { fs.rmSync(runTemp, { recursive: true, force: true }); }
    } },
    'check-pr-head.mjs': { fetchCurrentHead: () => binding.headSha },
    'review-head-guard.mjs': {
      createReviewHeadGuard: () => ({ signal: new AbortController().signal, check: async () => true, start() {}, stop() {} }),
      reviewStopCode: () => null,
    },
    'post-ocr-comments.mjs': { run: async input => {
      assert.deepEqual(input.args, ['--repo', 'owner/repo', '--pr', '1', '--result', resultPath]);
      assert.equal(input.expectedSha, binding.headSha);
      assert.equal(input.expectedResultSha256, env.VALIDATED_RESULT_SHA256);
      assert.equal(input.token, 'target-test');
      calls.push('post');
      return 1;
    } },
  };
  return { env, files, outputs, calls, hostInputs, batch, modules, imports: async source => {
    const module = modules[source] ?? modules[source.split('/').at(-1)];
    assert.ok(module, `unexpected import: ${source}`);
    return module;
  } };
}

test('HEAD abort at the final write boundary cannot leave a successful result', async () => {
  const value = fixture();
  const controller = new AbortController();
  value.modules['review-head-guard.mjs'] = {
    createReviewHeadGuard: () => ({ signal: controller.signal, check: async () => true, start() {}, stop() {} }),
    reviewStopCode: signal => signal.aborted ? 'HEAD_CHANGED' : null,
  };
  const runner = value.modules['run-batched-review.mjs'].runBatchedReview;
  value.modules['run-batched-review.mjs'].runBatchedReview = async options => {
    const result = await runner(options);
    controller.abort('HEAD_CHANGED');
    return result;
  };
  const execution = await execute('Run Antigravity review host', value.imports, { ...value.env, DECISION_ROUTING_MODE: 'off' });
  const result = JSON.parse(value.files.get('/tmp/ocr-result.json'));
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'HEAD_CHANGED', JSON.stringify(execution.logs));
  assert.equal(execution.exitCode, 1);
  assert.ok(value.outputs.some(output => output.includes('REVIEW_HEAD_STOP_REASON=HEAD_CHANGED')));
});

test('workflow publishes provider evidence only when it matches the final failed receipt attempt', async () => {
  const runScenario = async (finalStatus, includeOtherFailedBatch = false) => {
    const value = fixture();
    const secondBatch = {
      ...value.batch,
      id: 'batch-002-2222222222222222',
      recordIds: ['record-b'],
      prompt: `${value.batch.prompt} other batch`,
    };
    if (includeOtherFailedBatch) {
      value.modules['ocr-review-context-compiler.mjs'].compileReviewBatches = () => ({
        batches: [value.batch, secondBatch], coverage: { complete: true }, diagnostics: [],
      });
    }
    value.modules['run-routing-review.mjs'] = {
      runRoutingReview: async options => {
        const otherBatch = options.prompt.includes('other batch');
        const attemptReceipts = [];
        if (otherBatch) {
          options.onDiagnostic('OCR_MODEL_ATTEMPT model=primary attempt=1 phase=start');
          options.onDiagnostic('ANTIGRAVITY_HOST_DIAGNOSTIC stage=model_result reason=failed_status output_format=parsed_json exit_code=na attempt=1');
          options.onDiagnostic('AGY_ERROR_DIAGNOSTIC category=service_unavailable status=UNAVAILABLE error_code=502 code_kind=http retryable=unknown attempt=1');
          attemptReceipts.push({ attemptIndex: 1, modelId: 'primary', status: 'failed' });
        } else {
          options.onDiagnostic('OCR_MODEL_ATTEMPT model=primary attempt=1 phase=start');
          options.onDiagnostic('ANTIGRAVITY_HOST_DIAGNOSTIC stage=model_result reason=failed_status output_format=parsed_json exit_code=na attempt=1');
          options.onDiagnostic('AGY_ERROR_DIAGNOSTIC category=service_unavailable status=UNAVAILABLE error_code=503 code_kind=http retryable=unknown attempt=1');
          attemptReceipts.push({ attemptIndex: 1, modelId: 'primary', status: 'failed' });
        }
        if (!otherBatch && finalStatus === 'success') {
          options.onDiagnostic('OCR_MODEL_ATTEMPT model=primary attempt=2 phase=start');
          attemptReceipts.push({ attemptIndex: 2, modelId: 'primary', status: 'success' });
        }
        for (const attemptReceipt of attemptReceipts) {
          options.onAttemptReceipt?.(attemptReceipt);
          options.onPhaseAAttemptReceipt?.(attemptReceipt);
        }
        return otherBatch || finalStatus === 'failed' || finalStatus === 'audit_incomplete'
          ? { status: 'failed', coverage: 0, findings: [], message: finalStatus === 'audit_incomplete' ? 'AUDIT_INCOMPLETE' : 'no coverage' }
          : { status: 'success', coverage: 0.5, findings: [], message: '' };
      },
    };
    value.modules['run-batched-review.mjs'].runBatchedReview = async ({
      batches, invokeBatch, onExecutionReceipt, writeResult,
    }) => {
      let result;
      for (const [index, batch] of batches.entries()) {
        const attempts = [];
        result = await invokeBatch(batch, index, {
          recordAttempt: attempt => attempts.push(attempt),
          workerIndex: 0,
        });
        onExecutionReceipt({
          batchId: batch.id,
          recordIds: [...batch.recordIds],
          attempts,
          status: 'failed',
        });
      }
      const incomplete = { ...result, status: 'failed', coverage: 0, findings: [], message: 'BATCH_REVIEW_INCOMPLETE' };
      await writeResult(incomplete);
      return incomplete;
    };

    await execute('Run Antigravity review host', value.imports, value.env);
    const envLines = value.outputs.join('').split('\n');
    const publicEnv = Object.fromEntries(envLines.filter(line => line.includes('='))
      .map(line => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator), line.slice(separator + 1)];
      }));
    return publicFailureDiagnosticFromEnv(publicEnv);
  };

  const coverageFailure = await runScenario('success');
  assert.doesNotMatch(coverageFailure ?? '', /UNAVAILABLE|503|提供元エラー|primary/);
  const auditFailure = await runScenario('audit_incomplete');
  assert.doesNotMatch(auditFailure ?? '', /UNAVAILABLE|503|提供元エラー|primary/);
  const otherBatchFailure = await runScenario('success', true);
  assert.doesNotMatch(otherBatchFailure ?? '', /UNAVAILABLE|503|502|提供元エラー|primary|Bearer|PRIVATE/);
  const finalAttemptFailure = await runScenario('failed');
  assert.match(finalAttemptFailure ?? '', /UNAVAILABLE/);
  assert.match(finalAttemptFailure ?? '', /503/);
});

test('production off Host entrypoint forwards the immutable Legacy prompt without Phase A authorization', async () => {
  const value = fixture();
  const env = { ...value.env, DECISION_ROUTING_MODE: 'off' };
  let hosts = 0;
  value.modules['run-routing-review.mjs'] = { runRoutingReview };
  const runHost = value.modules['antigravity-host.mjs'].runHost;
  value.modules['antigravity-host.mjs'].runHost = async options => {
    hosts += 1;
    return runHost(options);
  };
  const execution = await execute('Run Antigravity review host', async source => {
    assert.ok(!source.endsWith('prepare-review-routing.mjs'), 'off must not import preparation dependencies');
    assert.ok(!source.endsWith('review-model-catalog-source.mjs'), 'off must not load routing authorization catalog');
    return value.imports(source);
  }, env);
  assert.equal(hosts, 1, JSON.stringify(execution.logs));
  assert.equal(value.hostInputs[0].prompt, value.batch.prompt);
  assert.equal(value.hostInputs[0].authorizePhaseAAttempt, undefined);
  assert.equal(value.hostInputs[0].phaseAAttempt, undefined);
  assert.equal(typeof value.hostInputs[0].onAttemptReceipt, 'function');
});

test('off+enabled Host entrypoint supplies the bound flag and central certification inputs', async () => {
  const value = fixture();
  const env = { ...value.env, DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true', GITHUB_REPOSITORY: 'central/repo' };
  let input;
  value.modules['run-routing-review.mjs'] = { runRoutingReview: async options => { input = options; return { status: 'success' }; } };
  value.modules['antigravity-host.mjs'].runHost = async () => ({ status: 'success' });

  await execute('Run Antigravity review host', value.imports, env);

  assert.equal(input.expectedBinding.mode, 'off');
  assert.equal(input.expectedBinding.decisionLlmEnabled, true);
  assert.deepEqual(input.repoIdentity, { repo_id: 7, full_name: 'owner/repo' });
  assert.deepEqual(input.trustedInputs.certificationRepoIdentity, { repo_id: 7, full_name: 'central/repo' });
  assert.equal(input.authorityParams.centralRepoFullName, 'central/repo');
});

test('workflow prepares and consumes off-mode routes only when the explicit flag is enabled', () => {
  assert.match(workflow, /DECISION_LLM_ENABLED:\s*\$\{\{\s*vars\.DECISION_LLM_ENABLED\s*\|\|\s*'false'\s*\}\}/);
  const prepare = step('Prepare dynamic routing');
  assert.match(prepare, /DECISION_ROUTING_MODE == 'off'.*DECISION_LLM_ENABLED == 'true'/s);
  for (const name of ['Run Antigravity review host', 'Finalize routing audit', 'Reauthorize routing audit upload', 'Upload routing audit']) {
    const stage = step(name);
    assert.match(stage, /DECISION_LLM_ENABLED/);
    assert.match(stage, /DECISION_ROUTING_MODE.*'off'/);
  }
  const post = step('Post review comments');
  assert.match(post, /DECISION_LLM_ENABLED.*finalize-routing\.outcome == 'success'.*reauthorize-upload\.outputs\.AUTHORIZED == 'true'/s);
});

test('routing workflow entrypoints share the safe certification evidence reader', () => {
  for (const name of ['Run Antigravity review host', 'Finalize routing audit', 'Reauthorize routing audit upload',
    'Evaluate routing publish eligibility', 'Publish enforce review']) {
    assert.match(step(name), /createRoutingEvidenceReader/, `${name} must use the shared evidence path resolver`);
  }
});

test('Finalize routing audit prints the structured routing summary', () => {
  const finalizeStep = step('Finalize routing audit');
  assert.match(finalizeStep, /createRoutingLogSummary/);
  assert.match(finalizeStep, /OCR_ROUTING_SUMMARY/);
  assert.match(finalizeStep, /opencodereview_version_expected/);
  assert.match(finalizeStep, /opencodereview_version_actual/);
  assert.match(finalizeStep, /opencodereview_version_matches/);
});

test('pinned OpenCodeReview CLI compares its actual version and disables self-updates', () => {
  const installStep = step('Install pinned review tools');
  assert.match(installStep, /OPENCODEREVIEW_EXPECTED_VERSION: '1\.15\.2'/);
  assert.match(installStep, /@alibaba-group\/open-code-review@\$OPENCODEREVIEW_EXPECTED_VERSION/);
  assert.match(installStep, /compare-opencodereview-version\.mjs/);
  assert.match(installStep, /check-opencodereview-contract\.mjs/);
  assert.match(installStep, /OCR_NO_UPDATE/);
});

test('production shadow Host entrypoint reauthorizes absent routes with complete central authority inputs', async () => {
  const value = fixture();
  let hosts = 0;
  value.modules['run-routing-review.mjs'] = { runRoutingReview: input => runRoutingReview({ ...input,
    fetchCurrentAuthorization: value.modules['routing-authorization.mjs'].fetchCurrentRoutingAuthorization,
    evaluateStartup: () => ({ authorized: true }) }) };
  value.modules['antigravity-host.mjs'].runHost = async () => { hosts++; return { status: 'success' }; };
  await execute('Run Antigravity review host', value.imports, { ...value.env, DECISION_ROUTING_MODE: 'shadow' });
  assert.deepEqual(value.calls, ['authority']);
  assert.equal(hosts, 1);
});

test('production finalizer supplies the certified route and run path for a nonempty review', async () => {
  const value = fixture();
  const env = { ...value.env, OPENCODEREVIEW_VERSION_EXPECTED: '1.15.2',
    OPENCODEREVIEW_VERSION_ACTUAL: '1.15.2', OPENCODEREVIEW_VERSION_MATCH: 'true' };
  const result = await execute('Finalize routing audit', value.imports, env);
  assert.equal(result.exitCode, 0, result.logs.join('\n'));
  const summaryLine = result.logs.find(line => line.startsWith('OCR_ROUTING_SUMMARY '));
  assert.ok(summaryLine, 'finalizer must emit OCR_ROUTING_SUMMARY');
  const summary = JSON.parse(summaryLine.slice('OCR_ROUTING_SUMMARY '.length));
  assert.equal(summary.effective_mode, 'enforce');
  assert.equal(summary.selection_llm_status, 'not_requested');
  assert.equal(summary.selected_review_model, 'primary');
  assert.equal(summary.executed_review_model, 'primary');
  assert.deepEqual(summary.attempted_review_models, ['primary']);
  assert.equal(summary.audit_status, 'sealed');
  assert.equal(summary.opencodereview_version_expected, '1.15.2');
  assert.equal(summary.opencodereview_version_actual, '1.15.2');
  assert.equal(summary.opencodereview_version_matches, true);
  const finalAudit = JSON.parse(value.files.get('/run/ocr-routing/final.json'));
  assert.equal(finalAudit.executed_review_model, 'primary');
  assert.equal(finalAudit.result_sha256, value.env.VALIDATED_RESULT_SHA256);
});

test('OCR_ROUTING_SUMMARY redacts credential-shaped selected, executed, and attempted model IDs', async () => {
  const value = fixture();
  const credentials = [
    'AKIA1234567890ABCDEF.',
    'ASIA1234567890ABCDEF_suffix',
    'AIza0123456789abcdefghijklmn',
    'xoxb-123456789012-123456789012-123456789012',
    'ghp_dummy_secret_token_1234567890',
  ];
  const createSafeSummary = value.modules['ocr-routing-audit.mjs'].createRoutingLogSummary;
  value.modules['ocr-routing-audit.mjs'].createRoutingLogSummary = record => createSafeSummary({
    ...record,
    selected_review_model: credentials[0],
    host_success_model: credentials[1],
    executed_review_model: credentials[1],
    attempted_review_models: credentials,
  });

  const result = await execute('Finalize routing audit', value.imports, {
    ...value.env,
    OPENCODEREVIEW_VERSION_EXPECTED: '1.15.2',
    OPENCODEREVIEW_VERSION_ACTUAL: '1.15.2',
    OPENCODEREVIEW_VERSION_MATCH: 'true',
  });
  assert.equal(result.exitCode, 0);
  const summaryLine = result.logs.find(line => line.startsWith('OCR_ROUTING_SUMMARY '));
  assert.ok(summaryLine);
  for (const credential of credentials) assert.ok(!summaryLine.includes(credential), credential);
  const summary = JSON.parse(summaryLine.slice('OCR_ROUTING_SUMMARY '.length));
  assert.equal(summary.selected_review_model, 'unavailable');
  assert.equal(summary.executed_review_model, 'unavailable');
  assert.deepEqual(summary.attempted_review_models, credentials.map(() => 'unavailable'));
});

test('OCR_ROUTING_SUMMARY preserves ordinary model IDs containing sk-hyphen sequences', async () => {
  const value = fixture();
  const modelIds = [
    'task-processor-execution-model',
    'disk-cache-execution-model',
  ];
  const createSafeSummary = value.modules['ocr-routing-audit.mjs'].createRoutingLogSummary;
  value.modules['ocr-routing-audit.mjs'].createRoutingLogSummary = record => createSafeSummary({
    ...record,
    selected_review_model: modelIds[0],
    host_success_model: modelIds[1],
    executed_review_model: modelIds[1],
    attempted_review_models: modelIds,
  });

  const result = await execute('Finalize routing audit', value.imports, {
    ...value.env,
    OPENCODEREVIEW_VERSION_EXPECTED: '1.15.2',
    OPENCODEREVIEW_VERSION_ACTUAL: '1.15.2',
    OPENCODEREVIEW_VERSION_MATCH: 'true',
  });
  assert.equal(result.exitCode, 0);
  const summaryLine = result.logs.find(line => line.startsWith('OCR_ROUTING_SUMMARY '));
  assert.ok(summaryLine);
  const summary = JSON.parse(summaryLine.slice('OCR_ROUTING_SUMMARY '.length));
  assert.equal(summary.selected_review_model, modelIds[0]);
  assert.equal(summary.executed_review_model, modelIds[1]);
  assert.deepEqual(summary.attempted_review_models, modelIds);
});

test('production upload reauthorization accepts a normal zero-byte skip stream', async () => {
  const value = fixture(0);
  const env = { ...value.env };
  delete env.OCR_RESULT_PATH;
  const result = await execute('Reauthorize routing audit upload', value.imports, env);
  assert.equal(result.exitCode, 0, result.logs.join('\n'));
  assert.ok(value.outputs.includes('AUTHORIZED=true\n'));
  assert.deepEqual(value.calls, ['authority']);
});

for (const configuration of [
  { mode: 'off', reviewModelRoutingEnabled: true, description: 'dynamic routing opt-in' },
  { mode: 'off', decisionLlmEnabled: true, description: 'legacy Decision LLM opt-in' },
]) {
  test(`production upload reauthorization accepts the zero-byte skip in off mode with ${configuration.description}`, async () => {
    const value = fixture(0, configuration);
    const env = { ...value.env };
    delete env.OCR_RESULT_PATH;
    const result = await execute('Reauthorize routing audit upload', value.imports, env);
    assert.equal(result.exitCode, 0, result.logs.join('\n'));
    assert.ok(value.outputs.includes('AUTHORIZED=true\n'), `${result.logs.join('\n')}\n${value.outputs.join('')}`);
    assert.deepEqual(value.calls, ['authority']);
  });
}

test('production upload reauthorization accepts a valid reviewed result without a fixture-supplied result path', async () => {
  const value = fixture(1);
  const env = { ...value.env };
  delete env.OCR_RESULT_PATH;
  const result = await execute('Reauthorize routing audit upload', value.imports, env);
  assert.equal(result.exitCode, 0, result.logs.join('\n'));
  assert.ok(value.outputs.includes('AUTHORIZED=true\n'));
  assert.deepEqual(value.calls, ['authority']);
});

test('production skip Gate uses fresh complete authority inputs and the real eligibility function', async () => {
  const value = fixture(0);
  const result = await execute('Evaluate routing publish eligibility', value.imports, value.env);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(value.calls, ['authority']);
  assert.ok(value.outputs.includes('PUBLISH_AUTHORIZED=true\n'));
});

test('production publisher never reports published before a failed real post', async () => {
  const value = fixture(0);
  const finalizedAudit = JSON.parse(value.files.get('/run/ocr-routing/final.json'));
  assert.equal(finalizedAudit.result_sha256, value.env.VALIDATED_RESULT_SHA256);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(value.env.OCR_RESULT_PATH)).digest('hex'), finalizedAudit.result_sha256);
  const result = await execute('Publish enforce review', value.imports, value.env);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(value.calls, ['authority', 'post'], JSON.stringify(value.outputs));
  assert.ok(!value.outputs.some(output => output.includes('PUBLISHED=true')));
});

test('production publisher reports success only after its single real posting adapter succeeds', async () => {
  const value = fixture(0);
  value.modules['post-ocr-comments.mjs'].run = async () => {
    assert.ok(!value.outputs.some(output => output.includes('PUBLISHED=true')));
    value.calls.push('post');
    return 0;
  };
  const result = await execute('Publish enforce review', value.imports, value.env);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(value.calls, ['authority', 'post']);
  assert.deepEqual(value.outputs, ['PUBLISHED=true\n']);
});

test('routing artifact upload contains the public audit files and catalog snapshot', () => {
  const files = step('Upload routing audit').match(/path: \|\n([\s\S]*?)\n          if-no-files-found/)[1]
    .trim().split('\n').map(line => line.trim());
  assert.deepEqual(files, ['${{ runner.temp }}/ocr-routing/decision.json',
    '${{ runner.temp }}/ocr-routing/attempts.ndjson', '${{ runner.temp }}/ocr-routing/final.json',
    '${{ runner.temp }}/ocr-routing/review-model-catalog.json',
    '${{ runner.temp }}/ocr-routing/terminal-authorization.json',
    '${{ runner.temp }}/ocr-routing/route-explanation.json']);
});

// Resolve the final step's actual Actions output references, so missing YAML
// wiring cannot be hidden by supplying the intended environment directly.
async function completedCheck(value, steps) {
  const env = { ...value.env, CONCLUSION: 'failure', RESULT_PATH: '/nonexistent-routing-test-result',
    DETAILS_URL: 'https://github.com/central/repo/actions/runs/123' };
  const block = step('Update Check Run completed');
  for (const match of block.matchAll(/^          ([A-Z_]+): \$\{\{ (steps\.[^\n]+?) \}\}$/gm)) {
    env[match[1]] = match[2].split(' || ').map(reference => {
      const [, id, field, key] = reference.match(/^steps\.([\w-]+)\.(outputs|outcome)(?:\.([\w-]+))?$/) ?? [];
      return field === 'outputs' ? steps[id]?.outputs?.[key] : steps[id]?.outcome;
    }).find(Boolean) ?? '';
  }
  let body;
  await checkRun.updateCheckRun({ env, fetchImpl: async (_url, options) => {
    body = JSON.parse(options.body);
    return { ok: true };
  } });
  return body;
}

function stepResult(value, result) {
  return { outcome: result.exitCode ? 'failure' : 'success', outputs: Object.fromEntries(
    value.outputs.flatMap(output => output.trim().split('\n')).map(line => {
      const index = line.indexOf('=');
      return [line.slice(0, index), line.slice(index + 1)];
    })) };
}

test('production failed post reaches the completed Check Run as PUBLISH_FAILED', async () => {
  const value = fixture(0);
  const result = await execute('Publish enforce review', value.imports, value.env);
  const body = await completedCheck(value, {
    'routing-gate': { outcome: 'success', outputs: { ROUTING_FAILURE_REASON: '' } },
    'publish-enforce': stepResult(value, result),
  });
  assert.equal(body.conclusion, 'failure');
  assert.match(body.output.summary, /理由: PUBLISH_FAILED\./);
});

test('production final HEAD revalidation failure reaches the Check Run as HEAD_CHANGED', async () => {
  const value = fixture(0);
  const body = await completedCheck(value, {
    'routing-gate': { outcome: 'success', outputs: { ROUTING_FAILURE_REASON: '' } },
    'revalidate-before-publish': { outcome: 'failure', outputs: { HEAD_FAILURE_REASON: 'HEAD_CHANGED' } },
    'publish-enforce': { outcome: 'skipped' },
  });
  assert.match(body.output.summary, /理由: HEAD_CHANGED\./);
});

test('final HEAD revalidation without a mismatch reason reports HEAD_VALIDATION_FAILED', async () => {
  const value = fixture(0);
  const body = await completedCheck(value, { 'revalidate-before-publish': { outcome: 'failure' } });
  assert.match(body.output.summary, /理由: HEAD_VALIDATION_FAILED\./);
});

for (const [outcome, artifactId] of [['failure', 'artifact'], ['success', '']]) {
  test(`production artifact delivery ${outcome}/${artifactId || 'missing ID'} reports ROUTING_AUDIT_MISSING`, async () => {
    const value = fixture(0);
    const result = await execute('Evaluate routing publish eligibility', value.imports,
      { ...value.env, DELIVERY_OUTCOME: outcome, ARTIFACT_ID: artifactId });
    assert.equal(result.exitCode, 1);
    const body = await completedCheck(value, { 'routing-gate': stepResult(value, result) });
    assert.match(body.output.summary, /理由: ROUTING_AUDIT_MISSING\./);
    assert.match(body.output.summary, /actions\/runs\/123/);
  });
}

for (const name of ['Reauthorize routing audit upload', 'Evaluate routing publish eligibility']) {
  for (const failure of ['filesystem', 'json', 'api', 'code']) {
    test(`${name} suppresses untrusted ${failure} diagnostics`, async () => {
      const value = fixture(0);
      const marker = 'PR_BODY_SECRET_SENTINEL';
      if (failure === 'filesystem') {
        value.modules['node:fs'].default.readFileSync = () => { throw new Error(marker); };
      } else if (failure === 'json') {
        value.files.set('/run/ocr-routing/decision.json', marker);
      } else {
        value.modules['routing-authorization.mjs'].fetchCurrentRoutingAuthorization = async () => {
          throw Object.assign(new Error(marker), failure === 'code' ? { code: marker } : {});
        };
      }
      const result = await execute(name, value.imports, value.env);
      assert.equal(result.exitCode, 1);
      assert.doesNotMatch(result.logs.join('\n'), /PR_BODY_SE|Unexpected token|not valid JSON/);
      assert.match(result.logs.join('\n'), /ROUTING_ACTIVATION_DENIED/);
    });
  }
}

test('publisher HEAD change after the workflow recheck reaches the Check Run as HEAD_CHANGED', async () => {
  const value = fixture(0);
  value.modules['check-pr-head.mjs'].fetchCurrentHead = () => 'b'.repeat(40);
  const result = await execute('Publish enforce review', value.imports, value.env);
  assert.equal(result.exitCode, 1);
  assert.ok(!value.calls.includes('post'));
  const body = await completedCheck(value, { 'publish-enforce': stepResult(value, result) });
  assert.match(body.output.summary, /理由: HEAD_CHANGED\./);
});

test('a publisher entrypoint JSON failure emits only a fixed reason and reaches the Check Run', async () => {
  const value = fixture(0);
  value.files.set('/run/ocr-routing/final.json', 'PR_BODY_SECRET_SENTINEL');
  const result = await execute('Publish enforce review', value.imports, value.env);
  assert.equal(result.exitCode, 1);
  assert.doesNotMatch(result.logs.join('\n'), /PR_BODY_SE|Unexpected token/);
  assert.ok(!value.calls.includes('post'));
  const body = await completedCheck(value, { 'publish-enforce': stepResult(value, result) });
  assert.match(body.output.summary, /理由: PUBLISH_FAILED\./);
});

test('failed gate reason is retained when later publication steps are skipped', async () => {
  const value = fixture(0);
  const body = await completedCheck(value, {
    'routing-gate': { outcome: 'failure', outputs: { ROUTING_FAILURE_REASON: 'REVIEW_SCOPE_GAP_BLOCKED' } },
    'revalidate-before-publish': { outcome: 'skipped' }, 'publish-enforce': { outcome: 'skipped' },
  });
  assert.match(body.output.summary, /理由: REVIEW_SCOPE_GAP_BLOCKED\./);
});

test('publisher failure with no output still reports PUBLISH_FAILED', async () => {
  const value = fixture(0);
  const body = await completedCheck(value, { 'publish-enforce': { outcome: 'failure', outputs: {} } });
  assert.match(body.output.summary, /理由: PUBLISH_FAILED\./);
});

test('shadow upload diagnostics retain their existing behavior', async () => {
  const value = fixture(0);
  value.modules['node:fs'].default.readFileSync = () => { throw new Error('shadow diagnostic'); };
  const result = await execute('Reauthorize routing audit upload', value.imports,
    { ...value.env, DECISION_ROUTING_MODE: 'shadow' });
  assert.equal(result.exitCode, 0);
  assert.match(result.logs.join('\n'), /shadow diagnostic/);
});

test('startup denial reaches the completed Check Run through actual startup outputs', async () => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'routing-start-output-'));
  try {
    const value = fixture(0);
    const outputPath = path.join(directory, 'output');
    await assert.rejects(authorizeRoutingStart({
      env: { ...value.env, TARGET_TOKEN: '', GITHUB_OUTPUT: outputPath },
    }), { message: 'ROUTING_ACTIVATION_DENIED' });
    const outputs = Object.fromEntries(fs.readFileSync(outputPath, 'utf8').trim().split('\n').map(line => line.split('=')));
    assert.equal(outputs.ROUTING_START_AUTHORIZED, 'false');
    assert.equal(outputs.ROUTING_START_FAILURE_REASON, 'ROUTING_ACTIVATION_DENIED');
    const body = await completedCheck(value, {
      'routing-start': { outcome: 'failure', outputs },
      'routing-gate': { outcome: 'skipped' }, 'revalidate-before-publish': { outcome: 'skipped' },
      'publish-enforce': { outcome: 'skipped' },
    });
    assert.equal(body.conclusion, 'failure');
    assert.match(body.output.summary, /理由: ROUTING_ACTIVATION_DENIED\./);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('startup failure without outputs has a fixed activation-denied fallback', async () => {
  const body = await completedCheck(fixture(0), { 'routing-start': { outcome: 'failure' } });
  assert.match(body.output.summary, /理由: ROUTING_ACTIVATION_DENIED\./);
});

for (const [steps, reason] of [
  [{ 'routing-gate': { outputs: { ROUTING_FAILURE_REASON: 'ROUTING_AUDIT_MISSING' } } }, 'ROUTING_AUDIT_MISSING'],
  [{ 'revalidate-before-publish': { outcome: 'failure', outputs: { HEAD_FAILURE_REASON: 'HEAD_CHANGED' } } }, 'HEAD_CHANGED'],
  [{ 'publish-enforce': { outcome: 'failure', outputs: { PUBLISH_REASON: 'HEAD_VALIDATION_FAILED' } } }, 'HEAD_VALIDATION_FAILED'],
  [{ 'publish-enforce': { outcome: 'failure' } }, 'PUBLISH_FAILED'],
]) {
  test(`startup fallback cannot replace the higher-priority ${reason} reason`, async () => {
    const body = await completedCheck(fixture(0), {
      'routing-start': { outcome: 'failure', outputs: { ROUTING_START_FAILURE_REASON: 'ROUTING_ACTIVATION_DENIED' } },
      ...steps,
    });
    assert.match(body.output.summary, new RegExp(`理由: ${reason}\\.`));
  });
}

test('publisher HEAD retrieval failure reports HEAD_VALIDATION_FAILED without posting', async () => {
  const value = fixture(0);
  value.modules['check-pr-head.mjs'].fetchCurrentHead = () => { throw new Error('PR_BODY_SECRET_SENTINEL'); };
  const result = await execute('Publish enforce review', value.imports, value.env);
  assert.equal(result.exitCode, 1);
  assert.ok(!value.calls.includes('post'));
  const body = await completedCheck(value, { 'publish-enforce': stepResult(value, result) });
  assert.equal(body.conclusion, 'failure');
  assert.match(body.output.summary, /理由: HEAD_VALIDATION_FAILED\./);
  assert.doesNotMatch(body.output.summary + result.logs.join('\n'), /PR_BODY_SECRET_SENTINEL|HEAD_CHANGED/);
});

test('Host failure diagnostics report the active stage and only fixed reasons', async () => {
  const { classifyHostInitializationError } = await import('./ocr-public-failure.mjs');
  assert.equal(typeof classifyHostInitializationError, 'function');
  for (const [error, expected] of [
    [new ReferenceError('private reference'), 'REFERENCE_ERROR'],
    [new TypeError('private type'), 'TYPE_ERROR'],
    [new SyntaxError('private syntax'), 'SYNTAX_ERROR'],
    [Object.assign(new Error('private module'), { code: 'ERR_MODULE_NOT_FOUND' }), 'MODULE_NOT_FOUND'],
    [Object.assign(new Error('private file'), { code: 'ENOENT' }), 'FILE_NOT_FOUND'],
    [Object.assign(new Error('private permission'), { code: 'EACCES' }), 'PERMISSION_DENIED'],
    [Object.assign(new TypeError('private input'), { code: 'ERR_INVALID_ARG_TYPE' }), 'INVALID_INPUT'],
    [Object.assign(new TypeError('private input value'), { code: 'ERR_INVALID_ARG_VALUE' }), 'INVALID_INPUT'],
    [new Error('OCR_DIAGNOSTIC_SECRET_SENTINEL'), 'OTHER'],
    [new Proxy({}, { get() { throw new Error('OCR_DIAGNOSTIC_SECRET_SENTINEL'); } }), 'OTHER'],
  ]) {
    assert.equal(classifyHostInitializationError(error), expected);
  }

  const scenarios = [
    {
      stage: 'MODULE_IMPORT',
      reason: 'TYPE_ERROR',
      run: async (value, imports, marker) => execute('Run Antigravity review host', source => {
        if (source.endsWith('/run-routing-review.mjs')) throw new TypeError(marker);
        return imports(source);
      }, value.env),
    },
    {
      stage: 'EXECUTION_BINDING_PREPARE',
      reason: 'OTHER',
      run: async (value, imports, marker) => {
        value.modules['ocr-run-binding.mjs'].createRunBindingFromEnv = () => { throw new Error(marker); };
        return execute('Run Antigravity review host', imports, value.env);
      },
    },
    {
      stage: 'BATCH_EXECUTION',
      reason: 'OTHER',
      run: async (value, imports, marker) => {
        value.modules['run-batched-review.mjs'].runBatchedReview = async () => { throw new Error(marker); };
        return execute('Run Antigravity review host', imports, value.env);
      },
    },
  ];
  for (const scenario of scenarios) {
    const value = fixture();
    const marker = 'OCR_DIAGNOSTIC_SECRET_SENTINEL';
    const result = await scenario.run(value, value.imports, marker);
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.logs.filter(line =>
      line.startsWith('OCR_HOST_FAILURE_DIAGNOSTIC ') || line === 'REVIEW_EXECUTION_FAILED'), [
      `OCR_HOST_FAILURE_DIAGNOSTIC stage=${scenario.stage} reason=${scenario.reason}`,
      'REVIEW_EXECUTION_FAILED',
    ]);
    assert.doesNotMatch(result.logs.join('\n'), /OCR_DIAGNOSTIC_SECRET_SENTINEL/);
  }
});

for (const [name, reason] of [
  ['Prepare dynamic routing', 'ROUTING_ACTIVATION_DENIED'],
  ['Run Antigravity review host', 'REVIEW_EXECUTION_FAILED'],
  ['Finalize routing audit', 'ROUTING_AUDIT_MISSING'],
]) {
  for (const failure of ['binding', 'filesystem', 'json', 'api']) {
    test(`${name} contains enforce ${failure} exceptions at the production boundary`, async () => {
      const value = fixture();
      const marker = 'PR_BODY_SECRET_SENTINEL';
      const fail = () => { throw Object.assign(new Error(`/private/${marker}`), { code: marker }); };
      value.modules['antigravity-host.mjs'].runHost = fail;
      value.modules['run-routing-review.mjs'] = { runRoutingReview: fail };
      const preparation = value.modules['prepare-review-routing.mjs'];
      preparation.prepareRoutingStep = async () => {
        if (failure === 'binding') preparation.createRunBindingFromEnv();
        else if (failure === 'api') await value.modules['routing-authorization.mjs'].fetchCurrentRoutingAuthorization();
        else JSON.parse(value.modules['node:fs'].default.readFileSync('/run/ocr-routing/decision.json'));
      };
      if (failure === 'binding') {
        preparation.createRunBindingFromEnv = fail;
        value.modules['ocr-run-binding.mjs'].createRunBindingFromEnv = fail;
      } else if (failure === 'filesystem') {
        value.modules['node:fs'].default.readFileSync = fail;
      } else if (failure === 'json') {
        value.files.set('/run/ocr-review-context.json', marker);
        value.files.set('/run/ocr-routing/decision.json', marker);
      } else {
        value.modules['node:child_process'].execFileSync = fail;
        value.modules['routing-authorization.mjs'].fetchCurrentRoutingAuthorization = fail;
      }
      const result = await execute(name, value.imports, value.env);
      assert.equal(result.exitCode, 1);
      const diagnostic = name === 'Prepare dynamic routing'
        ? 'ROUTING_PREPARE_DIAGNOSTIC code=UNKNOWN stage=OTHER'
        : name === 'Finalize routing audit'
          ? 'ROUTING_AUDIT_DIAGNOSTIC code=UNKNOWN stage=LOAD_INPUTS reason=OTHER'
          : null;
      const phaseALogs = result.logs.filter(line => line.startsWith('OCR_PHASE_A '));
      assert.ok(phaseALogs.length <= 1);
      assert.ok(phaseALogs.every(line =>
        /^OCR_PHASE_A requested=(?:off|enabled) actual=(?:legacy|codegraph) analysis=(?:skipped|complete|partial|unavailable) structural=(?:skipped|complete|partial|unavailable) reason=[a-z0-9_]{1,64} accepted=\d+ dropped=\d+ provided=\d+ authorized=\d+ not_adoptable=\d+ security_denied=\d+ non_projectable=\d+ deduplicated=\d+ budget_dropped=\d+ included_in_prompt=\d+ change_coverage=(?:complete|incomplete) prompt_bytes=\d+ model=[A-Za-z0-9._:/+-]{1,128} analysis_elapsed_ms=\d+ compile_elapsed_ms=\d+ status=compiled$/.test(line)));
      assert.deepEqual(
        result.logs.filter(line => !line.startsWith('OCR_PHASE_A ') &&
          !line.startsWith('OCR_HOST_FAILURE_DIAGNOSTIC ')),
        [...(diagnostic ? [diagnostic] : []), reason],
      );
      assert.ok(result.logs.filter(line => line.startsWith('OCR_HOST_FAILURE_DIAGNOSTIC '))
        .every(line => /^OCR_HOST_FAILURE_DIAGNOSTIC stage=[A-Z_]+ reason=[A-Z_]+$/.test(line)));
      assert.doesNotMatch(result.logs.join('\n'), new RegExp(marker));
      assert.ok(!value.calls.includes('post'));
    });
  }

  test(`${name} contains shadow failures at the intended boundary`, async () => {
    const value = fixture();
    value.modules['node:fs'].default.readFileSync = () => { throw new Error('shadow diagnostic'); };
    value.modules['run-routing-review.mjs'] = {};
    value.modules['prepare-review-routing.mjs'].prepareRoutingStep = async () => { throw new Error('shadow diagnostic'); };
    const execution = execute(name, value.imports, { ...value.env, DECISION_ROUTING_MODE: 'shadow' });
    if (name === 'Run Antigravity review host') {
      const result = await execution;
      assert.equal(result.exitCode, 1);
      assert.deepEqual(result.logs.filter(line => !line.startsWith('OCR_HOST_FAILURE_DIAGNOSTIC ')),
        ['REVIEW_EXECUTION_FAILED']);
    } else {
      await assert.rejects(execution, /shadow diagnostic/);
    }
  });

  test(`${name} contains dependency import errors in enforce mode`, async () => {
    const value = fixture();
    const result = await execute(name, async source => {
      if (!source.startsWith('node:')) throw new Error('PR_BODY_SECRET_SENTINEL');
      return value.imports(source);
    }, value.env);
    assert.equal(result.exitCode, 1);
    const diagnostic = name === 'Prepare dynamic routing'
      ? 'ROUTING_PREPARE_DIAGNOSTIC code=UNKNOWN stage=OTHER'
      : name === 'Finalize routing audit'
        ? 'ROUTING_AUDIT_DIAGNOSTIC code=UNKNOWN stage=LOAD_INPUTS reason=OTHER'
        : null;
    assert.deepEqual(result.logs.filter(line => !line.startsWith('OCR_HOST_FAILURE_DIAGNOSTIC ')),
      [...(diagnostic ? [diagnostic] : []), reason]);
    assert.doesNotMatch(result.logs.join('\n'), /PR_BODY_SECRET_SENTINEL/);
  });
}

for (const name of ['Run Antigravity review host', 'Finalize routing audit']) {
  for (const command of ['git', 'gh']) {
    test(`${name} captures enforce ${command} stderr before handling command failure`, async () => {
      const value = fixture();
      value.modules['run-routing-review.mjs'] = {};
      let options;
      value.modules['routing-authorization.mjs'].hashRoutingSourceManifest = ({ listTrackedPaths }) => {
        listTrackedPaths('self-repo');
        return `sha256:${'d'.repeat(64)}`;
      };
      value.modules['node:child_process'].execFileSync = (binary, _args, input) => {
        if (binary === command) {
          options = input;
          throw new Error('PR_BODY_SECRET_SENTINEL');
        }
        return binary === 'gh' ? '7' : '';
      };
      const result = await execute(name, value.imports, value.env);
      assert.equal(result.exitCode, 1);
      assert.deepEqual(options?.stdio, ['ignore', 'pipe', 'pipe']);
      assert.doesNotMatch(result.logs.join('\n'), /PR_BODY_SECRET_SENTINEL/);
    });
  }
}

test('production finalizer contains a missing decision after failed preparation', async () => {
  const value = fixture();
  value.files.delete('/run/ocr-routing/decision.json');
  value.files.delete('/run/ocr-routing/final.json');
  const result = await execute('Finalize routing audit', value.imports, value.env);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.logs, [
    'ROUTING_AUDIT_DIAGNOSTIC code=UNKNOWN stage=LOAD_INPUTS reason=OTHER',
    'ROUTING_AUDIT_MISSING',
  ]);
  assert.doesNotMatch(result.logs.join('\n'), /ENOENT|review-model-catalog/);
  assert.ok(!value.files.has('/run/ocr-routing/final.json'));
  assert.deepEqual(value.calls, []);
});

test('production preparation captures enforce source-manifest git stderr', async () => {
  const value = fixture();
  let options;
  value.modules['node:child_process'].execFileSync = (_command, _args, input) => {
    options = input;
    throw new Error('PR_BODY_SECRET_SENTINEL');
  };
  value.modules['prepare-review-routing.mjs'].prepareRoutingStep = ({ execGit }) => execGit('git', [], { encoding: 'utf8' });
  const result = await execute('Prepare dynamic routing', value.imports, value.env);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(options?.stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(result.logs, [
    'ROUTING_PREPARE_DIAGNOSTIC code=UNKNOWN stage=OTHER',
    'ROUTING_ACTIVATION_DENIED',
  ]);
  assert.doesNotMatch(result.logs.join('\n'), /PR_BODY_SECRET_SENTINEL/);
});

test('failure diagnostics flow to PR Checks without relaxing the posting Gate', () => {
  const prepare = step('Prepare dynamic routing');
  const host = step('Run Antigravity review host');
  const audit = step('Finalize routing audit');
  const post = step('Post review comments');
  const checks = step('Update Check Run completed');
  assert.match(prepare, /PREPARE_FAILURE_CODE/);
  assert.match(prepare, /PREPARE_FAILURE_STAGE/);
  assert.match(host, /HOST_DIAG_REASON/);
  assert.match(host, /HOST_FAILURE_CODE/);
  assert.match(audit, /AUDIT_FAILURE_CODE/);
  for (const text of [prepare, host, audit]) assert.match(text, /GITHUB_ENV/);
  assert.match(post, /steps\.finalize-routing\.outcome == 'success'/);
  assert.match(post, /steps\.reauthorize-upload\.outputs\.AUTHORIZED == 'true'/);
  assert.match(post, /ROUTE_GUARD_FAILED != 'true'/);
  assert.match(checks, /update-check-run\.mjs/);
  assert.match(workflow, /id: post-review[\s\S]*?if: always\(\)/);
});

test('Host step handles bounded AGY_ERROR diagnostics without publishing raw stderr', () => {
  const host = step('Run Antigravity review host');
  assert.match(host, /parseAgyErrorDiagnostic/);
  assert.match(host, /HOST_AGY_DIAGNOSTIC/);
  assert.match(host, /GITHUB_ENV/);
});

function parallelAuditJournal(peak) {
  let timestamp = Date.parse('2026-12-07T00:00:00.000Z');
  const events = [];
  const emit = (batch, kind) => {
    const start = kind === 'attempt_started', end = kind === 'host_completed';
    const observedAt = ++timestamp;
    events.push({ ...event(), run_attempt_id: batch.toString(16).repeat(32),
      batch_index: batch, quota_protocol: 'parallel-v1', append_sequence: events.length + 1, event: kind,
      timestamp: new Date(observedAt).toISOString(), attempt_index: end ? null : 1,
      model: end ? null : 'primary', result: start || end ? null : 'host_validated_success',
      duration_ms: start || end ? null : 1, host_status: end ? 'success' : null,
      ...(start ? { quota: { kind: 'admitted', marks: 0, expires_at_ms: null, expires_in_ms: null,
        evaluated_at_ms: observedAt, recovery_probe: false } } : {}) });
  };
  const finish = batch => { emit(batch, 'attempt_completed'); emit(batch, 'host_completed'); };
  emit(1, 'attempt_started'); finish(1);
  for (let batch = 2; batch <= peak + 1; batch++) emit(batch, 'attempt_started');
  finish(2);
  emit(peak + 2, 'attempt_started');
  for (let batch = 3; batch <= peak + 2; batch++) finish(batch);
  return events;
}

test('trusted execution binding enforces exact protocol and actual concurrency', () => {
  const route = { selected_model_id: 'primary', fallback_models: [], selected_strategy: 'deep', effective_mode: 'enforce' };
  const validate = (journal, expectedConcurrency) => validateRoutingAttempts({
    attempts: journal, selectedRoute: route, certifiedBundle: bundle, expectedConcurrency });
  assert.equal(validate(attempts, 1).successModel, 'primary');
  for (const concurrency of [2, 3]) {
    const journal = parallelAuditJournal(concurrency);
    assert.equal(validate(journal, concurrency).successModel, 'primary');
    assert.throws(() => validate(parallelAuditJournal(concurrency + 1), concurrency), /AUDIT_EVENT_INVALID/);
    assert.throws(() => validate(journal, 1), /AUDIT_EVENT_INVALID/);
    assert.throws(() => validate(journal.map(({ quota_protocol, quota, append_sequence, ...rest }) => rest), concurrency), /AUDIT_EVENT_INVALID/);
    for (const key of ['quota_protocol', 'quota']) {
      const partial = structuredClone(journal);
      delete partial[0][key];
      assert.throws(() => validate(partial, concurrency), /AUDIT_EVENT_INVALID/);
    }
    assert.throws(() => validate(journal.map(({ quota, ...rest }) => rest), concurrency), /AUDIT_EVENT_INVALID/);
    assert.throws(() => validate(journal.map(value => ({ ...value, quota_protocol: 'unknown' })), concurrency), /AUDIT_EVENT_INVALID/);
    assert.equal(readReviewExecutionConcurrency(serializeReviewExecutionBinding(binding, concurrency), binding), concurrency);
  }
  for (const invalid of [undefined, '', '{}', serializeReviewExecutionBinding(binding, 2).replace('"effective_concurrency":2', '"effective_concurrency":4'), serializeReviewExecutionBinding({ ...binding, runAttempt: 2 }, 2)]) {
    assert.throws(() => readReviewExecutionConcurrency(invalid, binding), /RUN_BINDING_/);
  }
  assert.throws(() => serializeReviewExecutionBinding({ ...binding, mode: 'shadow' }, 2), /RUN_BINDING_INVALID/);
});

test('production finalization and upload reauthorization require the same trusted parallel execution binding', async () => {
  for (const concurrency of [2, 3]) {
    const value = fixture();
    const journal = parallelAuditJournal(concurrency);
    const store = records => value.files.set('/run/ocr-routing/attempts.ndjson', records.map(JSON.stringify).join('\n') + '\n');
    const env = { ...value.env, REVIEW_EXECUTION_BINDING: serializeReviewExecutionBinding(binding, concurrency) };
    store(journal);
    const finalized = await execute('Finalize routing audit', value.imports, env);
    assert.equal(finalized.exitCode, 0, finalized.logs.join('\n'));
    value.outputs.length = 0;
    const upload = await execute('Reauthorize routing audit upload', value.imports, env);
    assert.equal(upload.exitCode, 0, upload.logs.join('\n'));
    assert.ok(value.outputs.includes('AUTHORIZED=true\n'));
    const noProtocol = journal.map(({ quota_protocol, quota, append_sequence, ...rest }) => rest);
    for (const invalid of [noProtocol, parallelAuditJournal(concurrency + 1), journal.map((item, i) => i === 0 ? { ...item, quota: undefined } : item)]) {
      store(invalid);
      assert.equal((await execute('Finalize routing audit', value.imports, env)).exitCode, 1);
      value.outputs.length = 0;
      assert.equal((await execute('Reauthorize routing audit upload', value.imports, env)).exitCode, 1);
      assert.ok(value.outputs.includes('AUTHORIZED=false\n'));
    }
    store(journal);
    for (const badBinding of ['', '{}', serializeReviewExecutionBinding({ ...binding, headSha: 'b'.repeat(40) }, concurrency)]) {
      const badEnv = { ...env, REVIEW_EXECUTION_BINDING: badBinding };
      assert.equal((await execute('Finalize routing audit', value.imports, badEnv)).exitCode, 1);
      value.outputs.length = 0;
      assert.equal((await execute('Reauthorize routing audit upload', value.imports, badEnv)).exitCode, 1);
      assert.ok(value.outputs.includes('AUTHORIZED=false\n'));
    }
  }
});
