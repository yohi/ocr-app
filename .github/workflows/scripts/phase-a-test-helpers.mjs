import { EventEmitter } from 'node:events';

export function createPhaseAChangeRecords(count = 1) {
  return Array.from({ length: count }, (_, index) => {
    const line = index === 0 ? 3 : 7 + (index - 1) * 4;
    const name = index === 0 ? 'target' : `other${index === 1 ? '' : index}`;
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
