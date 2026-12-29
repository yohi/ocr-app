import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runHost } from './antigravity-host.mjs';
import { runRoutingReview } from './run-routing-review.mjs';
import { resolveCertifiedModels } from './validate-review-model-catalog.mjs';
import { validateRoutingDecisionRecord } from './ocr-routing-audit.mjs';

const validContext = { binding: { mode: 'enforce' }, repo_identity: { repoId: 1, fullName: 'owner/repo' } };
const readConfig = name => readFileSync(new URL('../config/' + name, import.meta.url));
const pendingCatalog = JSON.parse(readConfig('review-model-catalog.json'));
const pinnedIndex = JSON.parse(readConfig('review-certification-index.json'));
const pinnedInventory = JSON.parse(readConfig(pinnedIndex.cli_inventory.path));
const readPinnedEvidence = path => readConfig(path);
function pinnedEvidence(revokedRefs = []) {
  return { certification_refs: [], cli_available_models: pinnedInventory.models,
    index: pinnedIndex, revokedRefs, inventorySha256: pinnedIndex.cli_inventory.sha256,
    cliBinarySha256: pinnedInventory.cli_binary_sha256, readEvidence: readPinnedEvidence };
}
const certifiedCatalog = structuredClone(pendingCatalog);
certifiedCatalog.models = certifiedCatalog.models.map((model, index) => ({
  ...model,
  certification_status: 'certified',
  certification_reference: `sha256:${String(index + 1).padStart(64, '0')}`,
}));
const certificationEvidence = {
  certification_refs: certifiedCatalog.models.map(model => ({
    certification_reference: model.certification_reference,
    model_id: model.model_id,
    capability_tier: model.capability_tier,
    catalog_version: model.catalog_version,
  })),
  cli_available_models: certifiedCatalog.models.map(model => model.model_id),
};

function input(overrides = {}) {
  const calls = [];
  const env = { DECISION_ROUTING_MODE: 'enforce', DECISION_LLM_ENABLED: 'false', RUNNER_TEMP: '/tmp/run', ...(overrides.env ?? {}) };
  const expectedBinding = overrides.expectedBinding ?? {
    workflowRunId: '123', runAttempt: 1, headSha: 'a'.repeat(40), mode: env.DECISION_ROUTING_MODE,
    decisionLlmEnabled: env.DECISION_LLM_ENABLED === 'true',
    reviewModelRoutingEnabled: env.REVIEW_MODEL_ROUTING_ENABLED === 'true',
  };
  const decision = ['shadow', 'enforce'].includes(expectedBinding.mode)
    || (expectedBinding.mode === 'off' && (expectedBinding.decisionLlmEnabled === true || expectedBinding.reviewModelRoutingEnabled === true)) ? {
    schema_version: '1', effective_mode: expectedBinding.mode, decision_llm_enabled: expectedBinding.decisionLlmEnabled ?? false,
    head_sha: expectedBinding.headSha,
    workflow_run_id: expectedBinding.workflowRunId, run_attempt: expectedBinding.runAttempt,
    classification_status: 'unclassified_code', risk_floor: 'deep', reviewable_file_count: 2,
    proposed_strategy: 'deep', selected_strategy: expectedBinding.mode === 'shadow' ? null : 'deep',
    route_source: 'deterministic_fallback',
    decision_status: expectedBinding.mode === 'off' && !expectedBinding.decisionLlmEnabled ? 'disabled' : 'unavailable',
    egress_status: expectedBinding.mode === 'off' && !expectedBinding.decisionLlmEnabled ? 'not_checked' : 'denied',
    observer_status: 'not_started', decision_latency_ms: null, decision_api_cost: null,
    policy_version: 'v1', feature_schema_version: '3', decision_state_version: '1', model_catalog_version: 'v1',
  } : null;
  if (decision) validateRoutingDecisionRecord(decision);
  return {
    calls,
    decision,
    args: {
      env,
      context: validContext,
      prompt: 'review',
      runHost: async options => { calls.push(options); return { status: 'success' }; },
      runThreadHost: async options => { calls.push(options); return { status: 'success' }; },
      readRoute: async () => ({ selected_model_id: 'certified-primary', selected_strategy: 'deep', fallback_models: ['certified-fallback'], reviewable_file_count: 2, status: 'prepared' }),
      readDecision: async () => decision,
      readExecutionContext: async () => validContext,
      revalidateExecutionContext: async () => ({ certifiedBundle: { catalog: {}, evidence: { certification_refs: [], cli_available_models: ['certified-primary', 'certified-fallback'] } } }),
      fetchCurrentAuthorization: async () => ({ registry: {}, operationalDossiers: {} }),
      evaluateStartup: () => ({ authorized: true }),
      resolveModels: () => ({ primaryModelId: 'certified-primary', allowedFallbackModels: ['certified-fallback'] }),
      trustedInputs: { needsModel: true, catalog: { models: [{ model_id: 'certified-primary', certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: ['certified-fallback'] }, { model_id: 'certified-fallback', certification_status: 'certified', capability_tier: 'deep' }] } },
      readInstalledCliIdentity: async () => ({ binarySha256: '0'.repeat(64), resolvedPath: '/attested/bin/agy' }),
      createRecorder: async () => ({ onAttemptEvent: () => {}, runAttemptId: 'a'.repeat(32), seal: () => {} }),
      writeResult: async () => undefined,
      writeOutput: async () => undefined,
      onProgress: async () => undefined,
      repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
      expectedBinding,
      ...overrides,
    },
  };
}

test('off-mode deterministic routing uses the selected route when Decision LLM is disabled', async () => {
  const { calls, args } = input({ env: { DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'false',
    REVIEW_MODEL_ROUTING_ENABLED: 'true' } });
  const result = await runRoutingReview(args);
  assert.equal(result.status, 'success');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'certified-primary');
  assert.deepEqual(calls[0].fallbackModels, ['certified-fallback']);
});

function offModeTerminalFixture({ terminalModel, configuredModel = terminalModel, ownerFlag,
  probeAvailable, persist = () => undefined }) {
  const primary = pendingCatalog.strategies.deep.preferred_model_id;
  const fallback = pendingCatalog.models.find(item => item.model_id === primary).allowed_fallbacks;
  const diagnostics = [];
  const probeCalls = [];
  const persistCalls = [];
  let hostOptions;
  const env = { DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true',
    TARGET_REPO_PATH: '/tmp/repo', OCR_LLM_MODEL: configuredModel };
  if (ownerFlag !== undefined) env.OCR_LLM_MODEL_EXPLICITLY_CONFIGURED = ownerFlag;
  const fixture = input({
    env,
    readRoute: async () => ({ selected_model_id: primary, selected_strategy: 'deep',
      fallback_models: fallback, terminal_model_id: terminalModel, reviewable_file_count: 1, status: 'prepared' }),
    readExecutionContext: async () => ({}),
    fetchCurrentAuthorization: async () => ({ registry: { schema_version: '1', approvals: [], activations: [],
      revoked_refs: [] }, operationalDossiers: {} }),
    revalidateExecutionContext: async () => ({ certifiedBundle: { catalog: pendingCatalog,
      evidence: pinnedEvidence() } }),
    readInstalledCliIdentity: async () => ({ resolvedPath: '/attested/agy', binarySha256: 'a'.repeat(64) }),
    trustedInputs: { catalog: pendingCatalog, index: pinnedIndex, readEvidence: readPinnedEvidence },
    resolveModels: undefined,
    probeTerminalAvailability: async args => {
      probeCalls.push(args);
      return typeof probeAvailable === 'function' ? probeAvailable(args) : probeAvailable;
    },
    persistTerminalAuthorization: async args => {
      persistCalls.push(args);
      return persist(args);
    },
    onDiagnostic: line => diagnostics.push(line),
    runHost: async options => { hostOptions = options; return { status: 'success' }; },
    now: () => '2028-01-01T00:00:00.000Z',
  });
  return { fixture, diagnostics, probeCalls, persistCalls, primary, fallback,
    get hostOptions() { return hostOptions; } };
}

function hostChild(payload = { schema_version: '1.0', mode: 'review', status: 'success', coverage: 1, findings: [], message: 'ok' }) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: () => {}, once: () => {}, end: () => {} };
  queueMicrotask(() => {
    child.stdout.emit('data', JSON.stringify(payload));
    child.emit('close', 0, null);
  });
  return child;
}

function phaseAAttempt(prompt = 'verified Phase A prompt') {
  return {
    activation: null,
    repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
    snapshots: {
      baseTipSha: 'd'.repeat(40),
      mergeBaseSha: 'b'.repeat(40),
      headSha: 'a'.repeat(40),
    },
    mode: 'review',
    destination: 'antigravity',
    sourceManifestSha256: 'c'.repeat(64),
    batchId: 'batch-001-0123456789abcdef',
    prompt,
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    promptSha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
  };
}

test('Given revoked fresh authority, When invoked, Then Host is not called and denial is fixed', async () => {
  const fixture = input({
    revalidateExecutionContext: async () => { throw Object.assign(new Error('ROUTING_ACTIVATION_DENIED'), { code: 'ROUTING_ACTIVATION_DENIED' }); },
  });
  const result = await runRoutingReview(fixture.args);
  assert.deepStrictEqual(result, { schema_version: '1.0', mode: 'review', status: 'failed', coverage: 0, findings: [], message: 'ROUTING_ACTIVATION_DENIED' });
  assert.equal(fixture.calls.length, 0);
});

test('Phase A denial blocks Host spawn in off, global opt-in, shadow, and enforce, including route-less shadow', async () => {
  for (const scenario of [
    { mode: 'off', decisionLlmEnabled: false, route: true },
    { mode: 'off', decisionLlmEnabled: true, route: true },
    { mode: 'shadow', decisionLlmEnabled: false, route: true },
    { mode: 'shadow', decisionLlmEnabled: false, route: true, phaseMode: 'enabled' },
    { mode: 'shadow', decisionLlmEnabled: false, route: false },
    { mode: 'enforce', decisionLlmEnabled: false, route: true },
  ]) {
    const authorizationCalls = [];
    let spawns = 0;
    const fixture = input({
      env: {
        DECISION_ROUTING_MODE: scenario.mode,
        OCR_CODEGRAPH_PHASE_A_MODE: scenario.phaseMode ?? 'off',
        DECISION_LLM_ENABLED: String(scenario.decisionLlmEnabled),
        RUNNER_TEMP: '/tmp/run',
        TARGET_REPO_PATH: '/tmp/target-repo',
        OCR_LLM_MODEL: 'certified-primary',
      },
      prompt: 'verified Phase A prompt',
      cwd: '/tmp/trusted',
      readRoute: async () => scenario.route
        ? ({ selected_model_id: 'certified-primary', selected_strategy: 'deep',
          fallback_models: ['certified-fallback'],
          ...(scenario.decisionLlmEnabled ? { terminal_model_id: 'certified-primary' } : {}),
          reviewable_file_count: 2, status: 'prepared' })
        : null,
      phaseAAttempt: phaseAAttempt(),
      authorizePhaseAAttempt: async authorization => {
        authorizationCalls.push(authorization);
        return false;
      },
      onPhaseAAttemptReceipt: () => {},
      runHost,
      spawn: () => {
        spawns += 1;
        return hostChild();
      },
      maxRetries: 0,
    });

    const result = await runRoutingReview(fixture.args);
    assert.equal(result.status, 'failed', JSON.stringify(scenario));
    assert.equal(spawns, 0, JSON.stringify(scenario));
    assert.equal(authorizationCalls.length, 0, 'caller-provided Phase A authorizers are ignored');
  }
});

test('enabled Phase A attempt is allowed only by the revalidated enforce route', async () => {
  let startupChecks = 0;
  const fixture = input({
    env: {
      DECISION_ROUTING_MODE: 'enforce',
      OCR_CODEGRAPH_PHASE_A_MODE: 'enabled',
      RUNNER_TEMP: '/tmp/run',
    },
    phaseAAttempt: phaseAAttempt(),
    onPhaseAAttemptReceipt: () => {},
    trustedInputs: {
      sourceManifestSha256: `sha256:${'c'.repeat(64)}`,
      catalog: {
        models: [
          { model_id: 'certified-primary', certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: ['certified-fallback'] },
          { model_id: 'certified-fallback', certification_status: 'certified', capability_tier: 'deep' },
        ],
      },
    },
    evaluateStartup: () => ({ authorized: ++startupChecks <= 2 }),
    runHost: async options => ({
      status: await options.authorizePhaseAAttempt({
        activation: null,
        repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
        snapshots: phaseAAttempt().snapshots,
        mode: 'enforce',
        modelId: 'certified-primary',
        destination: 'antigravity',
        sourceManifestSha256: 'c'.repeat(64),
        batchId: phaseAAttempt().batchId,
        prompt: 'verified Phase A prompt',
        promptBytes: Buffer.byteLength('verified Phase A prompt', 'utf8'),
        promptSha256: createHash('sha256').update('verified Phase A prompt', 'utf8').digest('hex'),
      }) ? 'success' : 'failed',
    }),
  });

  const result = await runRoutingReview(fixture.args);

  assert.equal(result.status, 'success');
  assert.equal(startupChecks, 2);
  assert.equal(fixture.calls.length, 0);
});

test('Phase A approval cannot bypass a revoked existing routing guard', async () => {
  let startupChecks = 0;
  let spawns = 0;
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'enforce', OCR_CODEGRAPH_PHASE_A_MODE: 'enabled' },
    prompt: 'verified Phase A prompt',
    cwd: '/tmp/trusted',
    phaseAAttempt: phaseAAttempt(),
    onPhaseAAttemptReceipt: () => {},
    trustedInputs: {
      sourceManifestSha256: 'c'.repeat(64),
      catalog: {
        models: [
          { model_id: 'certified-primary', certification_status: 'certified', capability_tier: 'deep', allowed_fallbacks: ['certified-fallback'] },
          { model_id: 'certified-fallback', certification_status: 'certified', capability_tier: 'deep' },
        ],
      },
    },
    evaluateStartup: () => ({ authorized: ++startupChecks === 1 }),
    runHost,
    spawn: () => {
      spawns += 1;
      return hostChild();
    },
    maxRetries: 0,
  });

  const result = await runRoutingReview(fixture.args);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.equal(startupChecks, 2);
  assert.equal(spawns, 0);
});

test('Phase A context is rejected instead of being forwarded to the legacy thread host', async () => {
  let threadCalls = 0;
  const fixture = input({
    mode: 'thread',
    phaseAAttempt: phaseAAttempt(),
    runThreadHost: async () => {
      threadCalls += 1;
      return { status: 'success' };
    },
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(threadCalls, 0);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'PHASE_A_REVIEW_MODE_INVALID');
});

test('Given authorized enforce route, When invoked, Then exact certified model and audit options reach Host', async () => {
  const fixture = input();
  await runRoutingReview(fixture.args);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].model, 'certified-primary');
  assert.deepEqual(fixture.calls[0].fallbackModels, ['certified-fallback']);
  assert.equal(fixture.calls[0].onProgress, undefined);
  assert.equal(typeof fixture.calls[0].onAttemptEvent, 'function');
  assert.equal(fixture.calls[0].runAttemptId, 'a'.repeat(32));
  assert.equal(fixture.calls[0].executablePath, '/attested/bin/agy');
  assert.equal(fixture.calls[0].routingMode, 'enforce');
});

test('Given a routed Host attempt, When spawn authorization runs, Then central authority is fetched and evaluated again', async () => {
  let authorizationFetches = 0;
  let authorizationChecks = 0;
  let spawnAuthorization;
  const fixture = input({
    fetchCurrentAuthorization: async () => {
      authorizationFetches++;
      return { registry: { fetch: authorizationFetches }, operationalDossiers: {} };
    },
    evaluateStartup: ({ registry }) => {
      authorizationChecks++;
      return { authorized: registry.fetch === authorizationFetches };
    },
    runHost: async options => {
      spawnAuthorization = options.authorizeBeforeSpawn;
      return { status: 'success' };
    },
  });

  await runRoutingReview(fixture.args);
  assert.equal(typeof spawnAuthorization, 'function');
  assert.equal(await spawnAuthorization(), true);
  assert.equal(authorizationFetches, 2);
  assert.equal(authorizationChecks, 2);
});

test('Given authority is revoked at a retry boundary, When Host returns denial, Then routing guard suppresses later mutations', async () => {
  const outputs = [];
  const fixture = input({
    writeOutput: async value => outputs.push(value),
    runHost: async options => {
      assert.equal(await options.authorizeBeforeSpawn(), false);
      return { schema_version: '1.0', mode: 'review', status: 'failed', coverage: 0, findings: [], message: 'ROUTING_ACTIVATION_DENIED' };
    },
    fetchCurrentAuthorization: async () => ({ registry: {}, operationalDossiers: {} }),
    evaluateStartup: () => ({ authorized: false }),
  });

  const result = await runRoutingReview(fixture.args);
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.deepEqual(outputs, ['ROUTE_GUARD_FAILED=true']);
});

test('Given a missing, invalid, or differently bound decision, When routing runs, Then neither mode starts Host', async () => {
  for (const mode of ['shadow', 'enforce']) {
    for (const invalidDecision of [
      null,
      {},
      { field: 'workflow_run_id', value: '456' },
      { field: 'run_attempt', value: 2 },
      { field: 'head_sha', value: 'b'.repeat(40) },
      { field: 'effective_mode', value: mode === 'shadow' ? 'enforce' : 'shadow' },
    ]) {
      const outputs = [];
      let recorderCalls = 0;
      const fixture = input({
        env: { DECISION_ROUTING_MODE: mode },
        writeOutput: async value => outputs.push(value),
        createRecorder: async () => { recorderCalls++; return null; },
        readDecision: async () => invalidDecision === null || !invalidDecision.field
          ? invalidDecision
          : { ...fixture.decision, [invalidDecision.field]: invalidDecision.value,
            ...(invalidDecision.field === 'effective_mode'
              ? { selected_strategy: invalidDecision.value === 'shadow' ? null : 'deep' }
              : {}) },
      });
      const result = await runRoutingReview(fixture.args);
      assert.equal(result.status, 'failed', `${mode}: ${JSON.stringify(invalidDecision)}`);
      assert.equal(result.message, invalidDecision === null || !invalidDecision.field
        ? 'RUN_BINDING_INVALID' : 'RUN_BINDING_MISMATCH');
      assert.equal(fixture.calls.length, 0, `${mode}: ${JSON.stringify(invalidDecision)}`);
      assert.equal(recorderCalls, 0, `${mode}: recorder created before decision guard`);
      assert.deepEqual(outputs, ['ROUTE_GUARD_FAILED=true']);
    }
  }
});

test('Given nested certification evidence and the real model resolver, When invoked, Then the certified route reaches Host', async () => {
  const primaryModelId = certifiedCatalog.strategies.deep.preferred_model_id;
  const fallbackModels = certifiedCatalog.models.find(model => model.model_id === primaryModelId).allowed_fallbacks;
  const fixture = input({
    trustedInputs: { catalog: certifiedCatalog },
    readRoute: async () => ({ selected_model_id: primaryModelId, selected_strategy: 'deep',
      fallback_models: [...fallbackModels], reviewable_file_count: 2, status: 'prepared' }),
    revalidateExecutionContext: async () => ({ certifiedBundle: { catalog: certifiedCatalog, evidence: certificationEvidence } }),
    resolveModels: resolveCertifiedModels,
  });
  await runRoutingReview(fixture.args);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0].model, primaryModelId);
  assert.deepEqual(fixture.calls[0].fallbackModels, fallbackModels);
});

test('Given a fake PATH agy and distinct attested executable, When enforce runs, Then only attested path is spawned', async () => {
  const root = mkdtempSync(join(tmpdir(), 'routing-host-'));
  try {
    const fakePath = join(root, 'path');
    const attestedDir = join(root, 'attested');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(fakePath);
    mkdirSync(attestedDir);
    const fakeAgy = join(fakePath, 'agy');
    const attestedAgy = join(attestedDir, 'agy');
    writeFileSync(fakeAgy, '#!/bin/sh\nexit 9\n');
    writeFileSync(attestedAgy, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeAgy, 0o755);
    chmodSync(attestedAgy, 0o755);
    const binarySha256 = createHash('sha256').update(await import('node:fs').then(fs => fs.readFileSync(attestedAgy))).digest('hex');
    const commands = [];
    const fixture = input({
      env: { DECISION_ROUTING_MODE: 'enforce', RUNNER_TEMP: root, PATH: fakePath },
      runHost,
      cwd: root,
      readInstalledCliIdentity: () => ({ binarySha256, resolvedPath: attestedAgy }),
      revalidateExecutionContext: async ({ cliBinarySha256 }) => {
        if (cliBinarySha256 !== binarySha256) throw new Error('REVIEW_CERTIFICATION_INVALID');
        return { certifiedBundle: { catalog: {}, evidence: { certification_refs: [],
          cli_available_models: ['certified-primary', 'certified-fallback'] } } };
      },
      spawn: command => { commands.push(command); return hostChild(); },
    });
    const result = await runRoutingReview(fixture.args);
    assert.equal(result.status, 'success', result.message);
    assert.deepEqual(commands, [attestedAgy]);

    commands.length = 0;
    const mismatched = input({
      env: { DECISION_ROUTING_MODE: 'enforce', RUNNER_TEMP: root, PATH: fakePath },
      runHost,
      cwd: root,
      readInstalledCliIdentity: async () => ({ binarySha256: '0'.repeat(64), resolvedPath: attestedAgy }),
      revalidateExecutionContext: async () => { throw new Error('REVIEW_CERTIFICATION_INVALID'); },
      spawn: command => { commands.push(command); return hostChild(); },
    });
    const denied = await runRoutingReview(mismatched.args);
    assert.equal(denied.message, 'ROUTING_ACTIVATION_DENIED');
    assert.deepEqual(commands, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Given enforce route with no reviewable files, When invoked, Then it returns trusted skipped without Host or model proof', async () => {
  const observed = { events: [], sealCalled: false };
  const fixture = input({
    readRoute: async () => ({ reviewable_file_count: 0, selected_model_id: null, fallback_models: [] }),
    revalidateExecutionContext: async ({ trustedInputs }) => {
      assert.equal(trustedInputs.needsModel, false);
      return { certifiedBundle: null };
    },
    createRecorder: async () => ({ runAttemptId: 'b'.repeat(32), onAttemptEvent: event => observed.events.push(event), seal: () => { observed.sealCalled = true; } }),
  });
  const result = await runRoutingReview(fixture.args);
  assert.deepStrictEqual(result, { schema_version: '1.0', mode: 'review', status: 'skipped', coverage: 0, findings: [], message: 'REVIEW_SKIPPED_NO_REVIEWABLE_FILES' });
  assert.equal(observed.sealCalled, true);
  assert.deepEqual(observed.events, []);
  assert.equal(fixture.calls.length, 0);
});

test('Given invalid certification evidence, When invoked, Then Host is not called', async () => {
  const fixture = input({
    revalidateExecutionContext: async () => { throw new Error('REVIEW_CERTIFICATION_INVALID'); },
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.equal(fixture.calls.length, 0);
});

test('Given a cached registry but revoked fresh authority, When invoked, Then Host is not called', async () => {
  const fixture = input({
    trustedInputs: { registry: { cached: true }, operationalDossiers: { cached: true } },
    evaluateStartup: input => {
      assert.deepEqual(input.registry, { fresh: true });
      assert.deepEqual(input.operationalDossiers, { fresh: true });
      return { authorized: false };
    },
    fetchCurrentAuthorization: async () => ({ registry: { fresh: true }, operationalDossiers: { fresh: true } }),
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.equal(fixture.calls.length, 0);
});

test('Given shadow context binding mismatch, When invoked, Then Host is not called', async () => {
  const outputs = [];
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'shadow', RUNNER_TEMP: '/tmp/run' },
    readRoute: async () => ({ reviewable_file_count: 1 }),
    revalidateExecutionContext: async () => { throw Object.assign(new Error('ROUTING_EXECUTION_CONTEXT_INVALID'), { code: 'ROUTING_EXECUTION_CONTEXT_INVALID' }); },
    writeOutput: async value => outputs.push(value),
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'ROUTING_EXECUTION_CONTEXT_INVALID');
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(outputs, ['ROUTE_GUARD_FAILED=true']);
});

test('Given shadow observer setup failure, When invoked, Then Host continues without observer', async () => {
  const legacyResult = { status: 'success', output: 'legacy-result' };
  const onProgress = () => {};
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'shadow', RUNNER_TEMP: '/tmp/run' },
    readRoute: async () => ({ reviewable_file_count: 1 }),
    revalidateExecutionContext: async () => ({ certifiedBundle: null }),
    createRecorder: async () => { throw new Error('observer unavailable'); },
    model: 'legacy-model',
    fallbackModels: ['legacy-fallback'],
    onProgress,
    runHost: async options => { fixtureOptions = options; return legacyResult; },
  });
  let fixtureOptions;
  const result = await runRoutingReview(fixture.args);
  assert.deepEqual(result, legacyResult);
  assert.equal(fixtureOptions.routingMode, 'shadow');
  assert.equal(fixtureOptions.onAttemptEvent, undefined);
  assert.equal(fixtureOptions.model, 'legacy-model');
  assert.deepEqual(fixtureOptions.fallbackModels, ['legacy-fallback']);
  assert.equal(fixtureOptions.onProgress, onProgress);
});

test('Given off mode, When invoked, Then legacy Host runs without routing reads', async () => {
  const onProgress = () => {};
  const routingReads = { context: 0, route: 0, decision: 0 };
  const legacyHostOptions = { model: 'legacy-model', fallbackModels: ['legacy-fallback'], retryCount: 4,
    retryDelayMs: 250, customOption: 'preserved' };
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'off' },
    onProgress,
    ...legacyHostOptions,
    readExecutionContext: async () => { routingReads.context++; return validContext; },
    readRoute: async () => { routingReads.route++; return null; },
    readDecision: async () => { routingReads.decision++; return null; },
  });
  await runRoutingReview(fixture.args);
  assert.equal(fixture.calls.length, 1);
  assert.deepEqual(Object.fromEntries(Object.keys(legacyHostOptions).map(key => [key, fixture.calls[0][key]])), legacyHostOptions);
  assert.equal(fixture.calls[0].onProgress, onProgress);
  assert.deepEqual(routingReads, { context: 0, route: 0, decision: 0 });
});

test('Given off mode with decision opt-in, When invoked, Then the certified selected route reaches Host without target activation', async () => {
  let hostOptions;
  let startupEvaluations = 0;
  const registry = { schema_version: '1', approvals: [], activations: [], revoked_refs: [] };
  const primary = 'claude-opus-5-5-high';
  const fallbacks = ['claude-sonnet-5-5-high', 'gemini-4-hydrogen-high'];
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true', TARGET_REPO_PATH: '/tmp/justice' },
    readRoute: async () => ({ schema_version: '1', effective_mode: 'off', decision_llm_enabled: true,
      selected_model_id: primary, selected_strategy: 'deep', fallback_models: fallbacks,
      terminal_model_id: primary, reviewable_file_count: 2, status: 'prepared' }),
    readExecutionContext: async () => ({ binding: fixture.args.expectedBinding }),
    fetchCurrentAuthorization: async () => ({ registry, operationalDossiers: {} }),
    evaluateStartup: () => { startupEvaluations++; throw new Error('target activation must not be evaluated'); },
    revalidateExecutionContext: async ({ trustedInputs }) => {
      assert.equal(trustedInputs.needsModel, true);
      return { certifiedBundle: { catalog: pendingCatalog, evidence: pinnedEvidence() } };
    },
    readInstalledCliIdentity: async () => ({ resolvedPath: '/attested/agy', binarySha256: 'a'.repeat(64) }),
    createRecorder: async () => ({ onAttemptEvent: () => {}, runAttemptId: 'a'.repeat(32), seal: () => {} }),
    resolveModels: undefined,
    runHost: async options => {
      hostOptions = options;
      assert.equal(await options.authorizeBeforeSpawn(), true);
      return { status: 'success' };
    },
  });
  fixture.args.trustedInputs = { catalog: pendingCatalog, index: pinnedIndex, readEvidence: readPinnedEvidence,
    certificationRepoIdentity: { repo_id: 1, full_name: 'central-org/central-repo' } };

  const result = await runRoutingReview(fixture.args);

  assert.equal(result.status, 'success', result.message);
  assert.equal(startupEvaluations, 0);
  assert.equal(hostOptions.routingMode, 'off');
  assert.equal(hostOptions.decisionLlmEnabled, true);
  assert.equal(hostOptions.model, primary);
  assert.deepEqual(hostOptions.fallbackModels, fallbacks);
  assert.equal(hostOptions.terminalDefaultModel, primary);
  assert.equal(Object.hasOwn(hostOptions, 'independentTerminalModel'), false);
  assert.equal(hostOptions.executablePath, '/attested/agy');
});

test('Given off-mode opt-in with invalid certification, When invoked, Then Host does not run', async () => {
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true' },
    readRoute: async () => ({ schema_version: '1', effective_mode: 'off', decision_llm_enabled: true,
      selected_model_id: 'uncertified', selected_strategy: 'deep', fallback_models: [], reviewable_file_count: 1, status: 'prepared' }),
    fetchCurrentAuthorization: async () => ({ registry: { schema_version: '1', approvals: [], activations: [], revoked_refs: [] }, operationalDossiers: {} }),
    revalidateExecutionContext: async () => ({ certifiedBundle: null }),
  });

  const result = await runRoutingReview(fixture.args);

  assert.equal(result.status, 'failed');
  assert.deepEqual(fixture.calls, []);
});

test('Given opt-in env disagrees with the run binding, When invoked, Then Host is not called', async () => {
  const fixture = input({ env: { DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true' },
    expectedBinding: { workflowRunId: '123', runAttempt: 1, headSha: 'a'.repeat(40), mode: 'shadow', decisionLlmEnabled: false } });

  const result = await runRoutingReview(fixture.args);

  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'RUN_BINDING_MISMATCH');
  assert.deepEqual(fixture.calls, []);
});

test('Given shadow route binding mismatch, When invoked, Then no Host runs and only fixed denial is returned', async () => {
  const outputs = [];
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'shadow', RUNNER_TEMP: '/tmp/run' },
    readRoute: async () => ({ selected_model_id: 'proposal', reviewable_file_count: 1 }),
    revalidateExecutionContext: async () => { throw Object.assign(new Error('bad binding'), { code: 'ROUTING_EXECUTION_CONTEXT_INVALID' }); },
    writeOutput: async value => outputs.push(value),
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.message, 'ROUTING_EXECUTION_CONTEXT_INVALID');
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(outputs, ['ROUTE_GUARD_FAILED=true']);
});

test('Given shadow route absence, When invoked, Then fresh authorization precedes legacy Host without context or observer', async () => {
  const outputs = [];
  const order = [];
  const fixture = input({ env: { DECISION_ROUTING_MODE: 'shadow', RUNNER_TEMP: '/tmp/run' },
    readRoute: async () => null,
    readExecutionContext: async () => { throw new Error('missing context must not be read for absent route'); },
    fetchCurrentAuthorization: async () => { order.push('authorize'); return { registry: {} }; },
    runHost: async options => { order.push('host'); assert.equal(options.onAttemptEvent, undefined); return { status: 'success' }; },
    writeOutput: async value => outputs.push(value) });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.status, 'success');
  assert.deepEqual(order, ['authorize', 'host']);
  assert.deepEqual(outputs, []);
});

test('shadow missing route cannot bypass freshly revoked activation', async () => {
  const fixture = input({ env: { DECISION_ROUTING_MODE: 'shadow' }, readRoute: async () => null,
    fetchCurrentAuthorization: async () => ({ registry: {} }), evaluateStartup: () => ({ authorized: false }) });
  assert.equal((await runRoutingReview(fixture.args)).message, 'ROUTING_ACTIVATION_DENIED');
  assert.deepEqual(fixture.calls, []);
});

test('off runs in a clean process with routing dependencies unavailable', () => {
  const loader = `export async function resolve(specifier, context, next) {
    if (specifier.startsWith('ajv')) throw new Error('routing dependency unavailable');
    return next(specifier, context);
  }`;
  const moduleUrl = new URL('./run-routing-review.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--experimental-loader', `data:text/javascript,${encodeURIComponent(loader)}`,
    '--input-type=module', '-e', `const {runRoutingReview} = await import(${JSON.stringify(moduleUrl)});
      const result = await runRoutingReview({env:{DECISION_ROUTING_MODE:'off'},runHost:async()=>({status:'success'})});
      if(result.status!=='success') process.exit(1);`], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});

test('RED 3-2: enforce checks CLI identity before reading route or decision and fails closed on identity error', async () => {
  const order = [];
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'enforce', RUNNER_TEMP: '/tmp/run' },
    fetchCurrentAuthorization: async () => { order.push('auth'); return { registry: {}, operationalDossiers: {} }; },
    evaluateStartup: () => { order.push('startup'); return { authorized: true }; },
    readInstalledCliIdentity: async () => { order.push('identity'); throw new Error('REVIEW_CLI_UNAVAILABLE'); },
    readExecutionContext: async () => { order.push('context'); return validContext; },
    readRoute: async () => { order.push('route'); return { selected_model_id: 'certified-primary', selected_strategy: 'deep', fallback_models: [], reviewable_file_count: 2, status: 'prepared' }; },
    readDecision: async () => { order.push('decision'); return fixture.decision; },
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.deepEqual(order, ['auth', 'startup', 'identity']);
  assert.equal(fixture.calls.length, 0);
});

test('Given invalid CLI identity, When enforce routing runs, Then execution context is not read', async () => {
  const order = [];
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'enforce', RUNNER_TEMP: '/tmp/run' },
    fetchCurrentAuthorization: async () => ({ registry: {}, operationalDossiers: {} }),
    evaluateStartup: () => ({ authorized: true }),
    readInstalledCliIdentity: async () => { order.push('identity'); return null; },
    readExecutionContext: async () => { order.push('context'); return validContext; },
    readRoute: async () => ({ selected_model_id: 'certified-primary', selected_strategy: 'deep', fallback_models: [], reviewable_file_count: 2, status: 'prepared' }),
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.deepEqual(order, ['identity']);
});

test('RED 3-2: enforce rejects a malformed CLI identity before reading route or decision', async () => {
  const order = [];
  const outputs = [];
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'enforce', RUNNER_TEMP: '/tmp/run' },
    readInstalledCliIdentity: async () => { order.push('identity'); return { binarySha256: 'not-a-hash', resolvedPath: '/attested/bin/agy' }; },
    readRoute: async () => { order.push('route'); return { selected_model_id: 'certified-primary', selected_strategy: 'deep', fallback_models: [], reviewable_file_count: 2, status: 'prepared' }; },
    readDecision: async () => { order.push('decision'); return fixture.decision; },
    writeOutput: async value => outputs.push(value),
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.deepEqual(order, ['identity']);
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(outputs, ['ROUTE_GUARD_FAILED=true']);
});

test('RED 3-2: enforce CLI identity failure suppresses Host and publish output', async () => {
  const outputs = [];
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'enforce', RUNNER_TEMP: '/tmp/run' },
    readInstalledCliIdentity: async () => { throw new Error('REVIEW_CLI_UNAVAILABLE'); },
    writeOutput: async value => outputs.push(value),
  });
  const result = await runRoutingReview(fixture.args);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(outputs, ['ROUTE_GUARD_FAILED=true']);
});

test('RED 3-2: enforce verifies CLI identity before route and decision in the success path', async () => {
  const order = [];
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'enforce', RUNNER_TEMP: '/tmp/run' },
    fetchCurrentAuthorization: async () => { order.push('auth'); return { registry: {}, operationalDossiers: {} }; },
    evaluateStartup: () => { order.push('startup'); return { authorized: true }; },
    readInstalledCliIdentity: async () => { order.push('identity'); return { binarySha256: '0'.repeat(64), resolvedPath: '/attested/bin/agy' }; },
    readRoute: async () => { order.push('route'); return { selected_model_id: 'certified-primary', selected_strategy: 'deep', fallback_models: ['certified-fallback'], reviewable_file_count: 2, status: 'prepared' }; },
    readDecision: async () => { order.push('decision'); return fixture.decision; },
  });
  await runRoutingReview(fixture.args);
  assert.equal(fixture.calls.length, 1);
  assert.deepEqual(order, ['auth', 'startup', 'identity', 'route', 'decision']);
});

test('RED 3-2: off and shadow modes do not read CLI identity', async () => {
  for (const mode of ['off', 'shadow']) {
    let identityCalls = 0;
    const fixture = input({
      env: { DECISION_ROUTING_MODE: mode, RUNNER_TEMP: '/tmp/run' },
      readInstalledCliIdentity: async () => { identityCalls++; return { binarySha256: '0'.repeat(64), resolvedPath: '/attested/bin/agy' }; },
      ...(mode === 'shadow' ? { readRoute: async () => ({ reviewable_file_count: 0, selected_model_id: null, fallback_models: [] }) } : {}),
    });
    const result = await runRoutingReview(fixture.args);
    assert.equal(result.status, 'success', `${mode}: expected success but got ${result.message}`);
    assert.equal(identityCalls, 0, `${mode}: CLI identity must not be read`);
  }
});

test('off-mode Decision LLM route remains usable after owner expiry while enforcing pinned model list', async () => {
  const pinnedCatalog = pendingCatalog;
  const primary = pinnedCatalog.strategies.deep.preferred_model_id;
  const fallback = pinnedCatalog.models.find(item => item.model_id === primary).allowed_fallbacks;
  const index = pinnedIndex;
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true', TARGET_REPO_PATH: '/tmp/repo',
      OCR_LLM_MODEL: 'gpt-oss-120b-medium' },
    readRoute: async () => ({ selected_model_id: primary, selected_strategy: 'deep',
      fallback_models: fallback, terminal_model_id: 'gpt-oss-120b-medium', reviewable_file_count: 1, status: 'prepared' }),
    readExecutionContext: async () => ({}),
    fetchCurrentAuthorization: async () => ({ registry: { schema_version: '1', approvals: [], activations: [],
      revoked_refs: [] }, operationalDossiers: {} }),
    revalidateExecutionContext: async () => ({ certifiedBundle: { catalog: pinnedCatalog,
      evidence: pinnedEvidence() } }),
    readInstalledCliIdentity: async () => ({ resolvedPath: '/attested/agy', binarySha256: 'a'.repeat(64) }),
    trustedInputs: { catalog: pinnedCatalog, index, readEvidence: readPinnedEvidence },
    resolveModels: undefined,
    now: () => '2028-01-01T00:00:00.000Z',
    runHost: async options => {
      assert.equal(options.model, primary);
      assert.deepEqual(options.fallbackModels, fallback);
      assert.equal(options.terminalDefaultModel, 'gpt-oss-120b-medium');
      assert.equal(await options.authorizeBeforeSpawn(primary), true);
      assert.equal(await options.authorizeBeforeSpawn('gpt-oss-120b-medium'), true);
      return { status: 'success' };
    },
  });
  assert.equal((await runRoutingReview(fixture.args)).status, 'success');
  const blocked = input({
    ...fixture.args,
    readRoute: async () => ({ selected_model_id: 'unallowlisted', selected_strategy: 'deep',
      fallback_models: [], reviewable_file_count: 1, status: 'prepared' }),
    runHost: async () => { throw new Error('MUST_NOT_SPAWN'); },
  });
  assert.equal((await runRoutingReview(blocked.args)).status, 'failed');
  assert.deepEqual(blocked.calls, []);
});

test('off-mode opt-in skips an unapproved terminal before calling Host', async () => {
  const terminalModel = 'unknown-terminal-model';
  const scenario = offModeTerminalFixture({ terminalModel, ownerFlag: 'true', probeAvailable: false });

  const result = await runRoutingReview(scenario.fixture.args);

  assert.equal(result.status, 'success');
  assert.equal(scenario.hostOptions.model, scenario.primary);
  assert.deepEqual(scenario.hostOptions.fallbackModels, scenario.fallback);
  assert.equal(Object.hasOwn(scenario.hostOptions, 'terminalDefaultModel'), false);
  assert.deepEqual(scenario.diagnostics, ['OCR_TERMINAL_MODEL_SKIPPED reason=unavailable']);
});


test('off-mode execution denies a newly revoked model before CLI spawn', async () => {
  const pinnedCatalog = pendingCatalog;
  const primary = pinnedCatalog.strategies.deep.preferred_model_id;
  const fallback = pinnedCatalog.models.find(item => item.model_id === primary).allowed_fallbacks;
  const index = pinnedIndex;
  const primaryReference = pinnedCatalog.models.find(item => item.model_id === primary).certification_reference;
  const primaryApproval = index.certifications.find(entry => `sha256:${entry.sha256}` === primaryReference).approval_ref;
  let reads = 0;
  const fixture = input({
    env: { DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'true', TARGET_REPO_PATH: '/tmp/repo' },
    trustedInputs: { catalog: pinnedCatalog, index },
    resolveModels: undefined,
    readRoute: async () => ({ selected_model_id: primary, selected_strategy: 'deep',
      fallback_models: fallback, terminal_model_id: primary, reviewable_file_count: 1, status: 'prepared' }),
    readExecutionContext: async () => ({}),
    fetchCurrentAuthorization: async () => ({
      registry: { schema_version: '1', approvals: [], activations: [],
        revoked_refs: reads++ === 0 ? [] : [primaryApproval] },
      operationalDossiers: {},
    }),
    revalidateExecutionContext: async ({ trustedInputs }) => ({ certifiedBundle: {
      catalog: pinnedCatalog,
      evidence: pinnedEvidence(trustedInputs.registry.revoked_refs),
    } }),
    readInstalledCliIdentity: async () => ({ resolvedPath: '/attested/agy', binarySha256: 'a'.repeat(64) }),
    runHost: async options => {
      assert.equal(await options.authorizeBeforeSpawn(), false);
      return { status: 'failed', message: 'ROUTING_ACTIVATION_DENIED' };
    },
  });
  fixture.args.trustedInputs = { catalog: pinnedCatalog, index, readEvidence: readPinnedEvidence };
  assert.equal((await runRoutingReview(fixture.args)).status, 'failed');
  assert.equal(reads, 2);
});


test('off-mode opt-in authorizes an owner-selected live terminal without catalog certification', async () => {
  const terminalModel = 'gemini-4-neon-high';
  const scenario = offModeTerminalFixture({ terminalModel, ownerFlag: 'true', probeAvailable: true });
  scenario.fixture.args.persistTerminalAuthorization = async args => {
    scenario.persistCalls.push(args);
  };

  const result = await runRoutingReview(scenario.fixture.args);

  assert.equal(result.status, 'success');
  assert.equal(scenario.hostOptions.model, scenario.primary);
  assert.deepEqual(scenario.hostOptions.fallbackModels, scenario.fallback);
  assert.equal(scenario.hostOptions.terminalDefaultModel, terminalModel);
  assert.equal(scenario.hostOptions.independentTerminalModel, terminalModel);
  assert.equal(await scenario.hostOptions.authorizeBeforeSpawn(terminalModel), true);
  assert.equal(scenario.persistCalls[0]?.ownerConfigurationExplicitlyConfigured, true);
  assert.deepEqual(scenario.diagnostics, []);
});

test('off-mode opt-in normalizes the configured terminal alias before owner comparison', async () => {
  const terminalModel = 'gemini-3.7-flash-medium';
  const scenario = offModeTerminalFixture({ terminalModel, configuredModel: 'gemini-3.7-flash',
    ownerFlag: 'true', probeAvailable: true });
  scenario.fixture.args.persistTerminalAuthorization = async args => {
    scenario.persistCalls.push(args);
  };

  const result = await runRoutingReview(scenario.fixture.args);

  assert.equal(result.status, 'success');
  assert.equal(scenario.hostOptions.terminalDefaultModel, terminalModel);
  assert.equal(scenario.hostOptions.independentTerminalModel, terminalModel);
  assert.equal(scenario.probeCalls[0]?.model, terminalModel);
  assert.equal(scenario.persistCalls[0]?.model, terminalModel);
  assert.equal(await scenario.hostOptions.authorizeBeforeSpawn(terminalModel), true);
  assert.deepEqual(scenario.diagnostics, []);
});

test('off-mode opt-in cannot independently authorize a terminal without a valid explicit-owner signal', async () => {
  for (const ownerFlag of [undefined, 'false', 'owner-configured']) {
    const scenario = offModeTerminalFixture({
      terminalModel: 'gemini-4-neon-high',
      ownerFlag,
      probeAvailable: true,
    });
    const result = await runRoutingReview(scenario.fixture.args);

    assert.equal(result.status, 'success', String(ownerFlag));
    assert.equal(scenario.hostOptions.model, scenario.primary);
    assert.deepEqual(scenario.hostOptions.fallbackModels, scenario.fallback);
    assert.equal(Object.hasOwn(scenario.hostOptions, 'terminalDefaultModel'), false);
    assert.equal(scenario.probeCalls.length, 0);
    assert.equal(scenario.persistCalls.length, 0);
    assert.deepEqual(scenario.diagnostics, [
      'OCR_TERMINAL_MODEL_SKIPPED reason=owner_configuration_missing',
    ]);
  }
});

test('off-mode terminal config must match the run-bound route while certified models remain usable', async () => {
  const scenario = offModeTerminalFixture({
    terminalModel: 'gemini-4-neon-high',
    configuredModel: 'another-terminal-model',
    ownerFlag: 'true',
    probeAvailable: true,
  });
  const result = await runRoutingReview(scenario.fixture.args);

  assert.equal(result.status, 'success');
  assert.equal(scenario.hostOptions.model, scenario.primary);
  assert.deepEqual(scenario.hostOptions.fallbackModels, scenario.fallback);
  assert.equal(Object.hasOwn(scenario.hostOptions, 'terminalDefaultModel'), false);
  assert.equal(scenario.probeCalls.length, 0);
  assert.equal(scenario.persistCalls.length, 0);
  assert.deepEqual(scenario.diagnostics, [
    'OCR_TERMINAL_MODEL_SKIPPED reason=configuration_mismatch',
  ]);
});

test('enabled Phase A reuses Global Opt-In primary, fallback and terminal reauthorization', async () => {
  const terminalModel = 'gemini-4-neon-high';
  for (const probeAvailable of [true, false]) {
    const scenario = offModeTerminalFixture({ terminalModel, ownerFlag: 'true', probeAvailable });
    const args = scenario.fixture.args;
    args.env.OCR_CODEGRAPH_PHASE_A_MODE = 'enabled';
    args.phaseAAttempt = phaseAAttempt();
    args.prompt = args.phaseAAttempt.prompt;
    args.onPhaseAAttemptReceipt = () => {};
    args.trustedInputs.sourceManifestSha256 = args.phaseAAttempt.sourceManifestSha256;
    const quotaPoolState = {};
    args.quotaPoolState = quotaPoolState;
    let checks = 0;
    const revalidate = args.revalidateExecutionContext;
    args.revalidateExecutionContext = async options => {
      checks++;
      return revalidate(options);
    };
    let hostCalls = 0;
    args.runHost = async options => {
      hostCalls++;
      assert.equal(options.quotaPoolState, quotaPoolState);
      assert.equal(options.routingMode, 'off');
      assert.equal(options.decisionLlmEnabled, true);
      assert.equal(options.model, scenario.primary);
      assert.deepEqual(options.fallbackModels, scenario.fallback);
      assert.equal(options.terminalDefaultModel, probeAvailable ? terminalModel : undefined);
      const attempt = { ...args.phaseAAttempt, mode: 'off' };
      for (const modelId of [scenario.primary, ...scenario.fallback]) {
        assert.equal(await options.authorizePhaseAAttempt({ ...attempt, modelId }), true);
      }
      assert.equal(await options.authorizePhaseAAttempt({ ...attempt, modelId: terminalModel }), probeAvailable);
      assert.equal(await options.authorizePhaseAAttempt({ ...attempt, modelId: 'unselected-model' }), false);
      assert.equal(await options.authorizePhaseAAttempt({
        ...attempt, modelId: scenario.primary, prompt: 'tampered',
      }), false);
      // A subsequent loss of trusted route authority cannot be bypassed by Phase A.
      args.env.OCR_CODEGRAPH_PHASE_A_MODE = 'off';
      assert.equal(await options.authorizePhaseAAttempt({
        ...attempt, modelId: scenario.primary,
      }), false);
      return { status: 'success' };
    };
    const result = await runRoutingReview(args);
    assert.equal(result.status, 'success');
    assert.equal(hostCalls, 1);
    assert.equal(checks, 2 + scenario.fallback.length + Number(probeAvailable));
  }
});

test('spawn-time revalidation keeps deep fallbacks outside a fast strategy ceiling', async () => {
  let hostOptions;
  const fixture = input({
    readRoute: async () => ({
      schema_version: 2,
      selected_model_id: 'certified-fast',
      selected_strategy: 'fast',
      proposed_strategy: 'fast',
      decision_proposal: 'deep',
      risk_floor: 'fast',
      strategy_ceiling: 'fast',
      fallback_models: [],
      reviewable_file_count: 1,
      status: 'prepared',
      effective_mode: 'enforce',
      decision_llm_enabled: false,
    }),
    trustedInputs: {
      needsModel: true,
      catalog: {
        models: [
          { model_id: 'certified-fast', certification_status: 'certified', capability_tier: 'fast', allowed_fallbacks: ['certified-deep'] },
          { model_id: 'certified-deep', certification_status: 'certified', capability_tier: 'deep' },
        ],
      },
    },
    resolveModels: () => ({
      primaryModelId: 'certified-fast',
      allowedFallbackModels: ['certified-deep'],
    }),
    runHost: async options => {
      hostOptions = options;
      return { status: 'success' };
    },
  });
  fixture.args.readDecision = async () => ({
    ...fixture.decision,
    risk_floor: 'fast',
    selected_strategy: 'fast',
    proposed_strategy: 'fast',
  });

  const result = await runRoutingReview(fixture.args);

  assert.equal(result.status, 'success');
  assert.equal(hostOptions.model, 'certified-fast');
  assert.deepEqual(hostOptions.fallbackModels, []);
});

test('off+Decision does not offer an over-ceiling Terminal to Host', async () => {
  for (const terminalModel of [pendingCatalog.strategies.deep.preferred_model_id, 'uncatalogued-terminal']) {
    const scenario = offModeTerminalFixture({ terminalModel, ownerFlag: 'true', probeAvailable: true });
    scenario.fixture.args.readRoute = async () => ({
      selected_model_id: pendingCatalog.strategies.fast.preferred_model_id,
      selected_strategy: 'fast',
      proposed_strategy: 'fast',
      risk_floor: 'fast',
      strategy_ceiling: 'fast',
      fallback_models: [],
      terminal_model_id: terminalModel,
      reviewable_file_count: 1,
      status: 'prepared',
    });
    scenario.fixture.args.readDecision = async () => ({
      ...scenario.fixture.decision,
      risk_floor: 'fast',
      selected_strategy: 'fast',
      proposed_strategy: 'fast',
    });

    const result = await runRoutingReview(scenario.fixture.args);

    assert.equal(result.status, 'success');
    assert.equal(scenario.probeCalls.length, 0);
    assert.equal(scenario.hostOptions.terminalDefaultModel, undefined);
    assert.deepEqual(scenario.diagnostics, ['OCR_TERMINAL_MODEL_SKIPPED reason=strategy_ceiling']);
  }
});

test('off+Decision Host runs a catalogued independent Terminal that is absent from the pinned inventory', async () => {
  const terminalModel = 'pending-independent-terminal';
  const unrelatedModel = 'pending-unrelated-model';
  const pending = modelId => ({ model_id: modelId, capability_tier: 'deep', certification_status: 'pending',
    certification_reference: null, allowed_fallbacks: [], catalog_version: pendingCatalog.catalog_version });
  const catalog = { ...pendingCatalog,
    models: [...pendingCatalog.models, pending(terminalModel), pending(unrelatedModel)] };
  const scenario = offModeTerminalFixture({ terminalModel, ownerFlag: 'true', probeAvailable: true });
  const spawned = [];
  let hostModelIds;
  Object.assign(scenario.fixture.args, {
    trustedInputs: { catalog, index: pinnedIndex, readEvidence: readPinnedEvidence },
    revalidateExecutionContext: async () => ({ certifiedBundle: { catalog, evidence: pinnedEvidence() } }),
    readRoute: async () => ({ selected_model_id: scenario.primary, selected_strategy: 'deep',
      proposed_strategy: 'deep', risk_floor: 'deep', strategy_ceiling: 'deep',
      fallback_models: scenario.fallback, terminal_model_id: terminalModel,
      reviewable_file_count: 1, status: 'prepared' }),
    runHost: options => {
      hostModelIds = options.modelCatalog.models.map(entry => entry.model_id);
      return runHost({ ...options, cwd: '/tmp/repo', maxRetries: 0, spawn: (_command, args) => {
        const modelId = args[args.indexOf('--model') + 1];
        spawned.push(modelId);
        return hostChild(modelId === terminalModel ? undefined : { error: 'No capacity available' });
      } });
    },
  });

  const result = await runRoutingReview(scenario.fixture.args);

  assert.equal(result.status, 'success');
  assert.deepEqual(spawned, [scenario.primary, ...scenario.fallback, terminalModel]);
  assert.equal(hostModelIds.includes(unrelatedModel), false);
});

test('Global Opt-In Phase A does not spawn after fresh routing authority is lost', async () => {
  const scenario = offModeTerminalFixture({ terminalModel: 'gemini-4-neon-high',
    ownerFlag: 'true', probeAvailable: true });
  const args = scenario.fixture.args;
  args.env.OCR_CODEGRAPH_PHASE_A_MODE = 'enabled';
  args.phaseAAttempt = phaseAAttempt();
  args.prompt = args.phaseAAttempt.prompt;
  args.onPhaseAAttemptReceipt = () => {};
  args.trustedInputs.sourceManifestSha256 = args.phaseAAttempt.sourceManifestSha256;
  const load = args.fetchCurrentAuthorization;
  let reads = 0;
  args.fetchCurrentAuthorization = async options => ++reads === 1 ? load(options) : null;
  let spawns = 0;
  args.runHost = runHost;
  args.cwd = '/tmp/trusted';
  args.maxRetries = 0;
  args.spawn = () => {
    spawns++;
    return hostChild();
  };
  const result = await runRoutingReview(args);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, 'ROUTING_ACTIVATION_DENIED');
  assert.equal(spawns, 0);
  assert.equal(reads, 2);
});
