import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHost } from './antigravity-host.mjs';
import { runRoutingReview } from './run-routing-review.mjs';
import { phaseAAttemptOptions } from './ocr-phase-a-workflow.mjs';

export function createPhaseAChangeRecords(count = 1) {
  return Array.from({ length: count }, (_, index) => {
    const line = index === 0 ? 3 : 7 + (index - 1) * 4;
    let name = 'target';
    if (index === 1) name = 'other';
    else if (index > 1) name = `other${index}`;
    const content = `const ${name} = ${line};`;
    return {
      id: `add-${line}`,
      path: 'src/a.js',
      oldPath: 'src/a.js',
      newPath: 'src/a.js',
      side: 'head',
      line,
      kind: 'add',
      content,
    };
  });
}

export function createPhaseAAttemptBinding(attempt) {
  return {
    requestedMode: 'enabled',
    routeMode: 'enforce',
    expectedBinding: { mode: 'enforce', headSha: attempt.snapshots.headSha },
    repoIdentity: attempt.repoIdentity,
    snapshots: attempt.snapshots,
    sourceManifestSha256: attempt.sourceManifestSha256,
    phaseAAttempt: attempt,
    route: { selected_model_id: 'review-model', fallback_models: ['fallback-model'] },
  };
}

export function createMockedHostChild(output) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    write: chunk => { child.input = (child.input ?? '') + chunk; },
    once: () => {},
    end: () => {},
  };
  child.kill = () => child.emit('close', null, 'SIGTERM');
  queueMicrotask(() => {
    child.stdout.emit('data', output);
    child.emit('close', 0, null);
  });
  return child;
}

export function createPhaseAAttempt(batch, snapshots) {
  return {
    activation: null,
    repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
    snapshots,
    destination: 'antigravity',
    sourceManifestSha256: 'c'.repeat(64),
    batchId: batch.id,
    prompt: batch.prompt,
    promptBytes: batch.promptBytes,
    promptSha256: batch.promptSha256,
  };
}

export function createRoutingScenario(snapshots, reviewableFileCount) {
  const expectedBinding = {
    workflowRunId: '123',
    runAttempt: 1,
    headSha: snapshots.headSha,
    mode: 'enforce',
    decisionLlmEnabled: false,
  };
  const decision = {
    schema_version: '1',
    effective_mode: 'enforce',
    decision_llm_enabled: false,
    head_sha: snapshots.headSha,
    workflow_run_id: '123',
    run_attempt: 1,
    classification_status: 'unclassified_code',
    risk_floor: 'deep',
    reviewable_file_count: reviewableFileCount,
    proposed_strategy: 'deep',
    selected_strategy: 'deep',
    route_source: 'deterministic_fallback',
    decision_status: 'unavailable',
    egress_status: 'denied',
    observer_status: 'not_started',
    decision_latency_ms: null,
    decision_api_cost: null,
    policy_version: 'v1',
    feature_schema_version: '3',
    decision_state_version: '1',
    model_catalog_version: 'v1',
  };
  return { expectedBinding, decision };
}

export async function runAuthorizedPhaseAAttempt({
  context,
  batch,
  snapshots,
  fileCount,
  onAttemptReceipt,
  spawn,
  actualMode = 'codegraph',
}) {
  const tempDirectory = await mkdtemp(join(tmpdir(), 'ocr-phase-a-test-'));
  const { expectedBinding, decision } = createRoutingScenario(snapshots, fileCount);
  const phaseGateResults = [];
  try {
    const routed = await runRoutingReview({
    env: {
      DECISION_ROUTING_MODE: 'enforce',
      OCR_CODEGRAPH_PHASE_A_MODE: 'enabled',
      RUNNER_TEMP: tempDirectory,
    },
    context,
    prompt: batch.prompt,
    ...phaseAAttemptOptions({
      actualMode,
      batch,
      repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
      snapshots,
      sourceManifestSha256: 'c'.repeat(64),
      onAttemptReceipt,
    }),
    cwd: tempDirectory,
    maxRetries: 0,
    expectedBinding,
    repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
    readRoute: async () => ({
      selected_model_id: 'certified-primary',
      selected_strategy: 'deep',
      fallback_models: ['certified-fallback'],
      reviewable_file_count: fileCount,
      status: 'prepared',
    }),
    readDecision: async () => decision,
    readExecutionContext: async () => ({
      binding: expectedBinding,
      repo_identity: { repoId: 1, fullName: 'owner/repo', headSha: snapshots.headSha },
    }),
    revalidateExecutionContext: async () => ({
      certifiedBundle: {
        catalog: {},
        evidence: {
          certification_refs: [],
          cli_available_models: ['certified-primary', 'certified-fallback'],
        },
      },
    }),
    fetchCurrentAuthorization: async () => ({ registry: {}, operationalDossiers: {} }),
    evaluateStartup: () => ({ authorized: true }),
    resolveModels: () => ({
      primaryModelId: 'certified-primary',
      allowedFallbackModels: ['certified-fallback'],
    }),
    readInstalledCliIdentity: async () => ({
      binarySha256: '0'.repeat(64),
      resolvedPath: '/attested/bin/agy',
    }),
    trustedInputs: {
      sourceManifestSha256: 'c'.repeat(64),
      catalog: {
        models: [
          {
            model_id: 'certified-primary',
            certification_status: 'certified',
            capability_tier: 'deep',
            allowed_fallbacks: ['certified-fallback'],
          },
          { model_id: 'certified-fallback', certification_status: 'certified', capability_tier: 'deep' },
        ],
      },
    },
    createRecorder: async () => ({
      onAttemptEvent: () => {},
      runAttemptId: 'a'.repeat(32),
      seal: () => {},
    }),
    runHost: options => runHost({
      ...options,
      authorizePhaseAAttempt: async candidate => {
        const allowed = await options.authorizePhaseAAttempt(candidate);
        phaseGateResults.push({ allowed, candidate });
        return allowed;
      },
      spawn,
    }),
    });
    return { routed, phaseGateResults };
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

export function createSuccessfulHostResult() {
  return JSON.stringify({
    schema_version: '1.0',
    mode: 'review',
    status: 'success',
    coverage: 1,
    findings: [],
    message: '',
  });
}

export function createPhaseATestContext(records) {
  const headSha = 'c'.repeat(40);
  return {
    internalContext: {
      snapshots: { baseTipSha: 'a'.repeat(40), mergeBaseSha: 'b'.repeat(40), headSha },
      verifiedSelection: {
        complete: true,
        reviewableFiles: [{ path: 'src/a.js', status: 'modified' }],
        excludedFiles: [],
      },
      records: records.map(record => ({ ...record })),
      fallbackDiff: '',
    },
    legacyContext: {
      base_ref: 'master',
      commit_sha: headSha,
      reviewable_files: [{ path: 'src/a.js', status: 'modified' }],
      excluded_files: [],
      rules: { schema_version: '1', groups: [] },
      diff: 'diff --git a/src/a.js b/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n+const target = 1;',
    },
  };
}
