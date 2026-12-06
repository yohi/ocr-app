import assert from 'node:assert/strict';
import { execFile as nodeExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { readChangedFiles } from './ocr-diff-files.mjs';
import { buildStructuralContext } from './build-structural-context.mjs';
import { preparePhaseACompilation } from './ocr-phase-a-workflow.mjs';
import {
  buildInternalReviewContext, resolveReviewSnapshots,
} from './prepare-ocr-review-context.mjs';
import { validateBoundPreview } from './opencodereview-contract.mjs';
import { compileReviewBatches, validateBatchPlan } from './ocr-review-context-compiler.mjs';
import { resolveBatchLimits, runHost } from './antigravity-host.mjs';
import { runBatchedReview } from './run-batched-review.mjs';
import { runRoutingReview } from './run-routing-review.mjs';
import { validateReviewResult } from './validate-ocr-result.mjs';
import { test } from 'node:test';

test('ocr-engine.yml propagates the same authorized evidence through compilation, validation, and execution', () => {
  const workflow = readFileSync(new URL('../ocr-engine.yml', import.meta.url), 'utf8');
  const hostStepStart = workflow.indexOf('      - name: Run Antigravity review host');
  const hostStepEnd = workflow.indexOf('\n      - name:', hostStepStart + 1);
  assert.notEqual(hostStepStart, -1);
  assert.notEqual(hostStepEnd, -1);
  const hostStep = workflow.slice(hostStepStart, hostStepEnd);

  assert.match(hostStep, /const evidence = phaseACompilation\.evidence;/);
  assert.match(
    hostStep,
    /const compiledPlan = compileReviewBatches\(\{\s*context,\s*evidence,\s*limits,\s*prNumber,\s*\}\);/,
  );
  assert.match(
    hostStep,
    /const planValidation = validateBatchPlan\(\{\s*context,\s*batches: compiledPlan\.batches,\s*evidence,\s*limits,\s*prNumber,\s*\}\);/,
  );
  assert.match(
    hostStep,
    /const result = await runBatchedReview\(\{\s*context,\s*batches: compiledPlan\.batches,\s*evidence,\s*prNumber,\s*limits,/,
  );
});

// ---------------------------------------------------------------------------
// T-18 — production-equivalent offline integration test.
//
// Real production code (no test doubles): resolveReviewSnapshots, the real
// `ocr` CLI (`delegate preview` + `delegate rule`), readChangedFiles,
// validateBoundPreview, buildInternalReviewContext, extractChangeRecords
// (via buildInternalReviewContext), buildStructuralContext (with real git
// tree/blob readers), preparePhaseACompilation, normalizeEvidence,
// projectAuthorizedEvidence, compileReviewBatches, validateBatchPlan,
// runBatchedReview, runRoutingReview, runHost and its Phase A attempt gate,
// validateBatchPlan re-validation inside runBatchedReview, validateReviewResult.
//
// Mocked external boundaries only:
//   - CodeGraph sandbox generation edge (pinned CLI protocol emulation; the
//     outputs mirror the real fixture blob content, which is verified with
//     real `git cat-file` before use),
//   - Routing Authority (route/decision/execution-context readers),
//   - LLM Host (mocked child process behind the real runHost attempt gate).
// No legacyContext.symbols inventory exists anywhere in the production path.
// ---------------------------------------------------------------------------
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.com',
};

const FIXTURE_FILES = {
  'src/service.js': {
    head: [
      'export function reviewTarget(value) {',
      '  const checksum = Number(value) || 0;',
      '  return reviewTarget(checksum);',
      '}',
      'export function unchangedHelper() {',
      "  return 'fixture-unchanged';",
      '}',
    ].join('\n'),
    base: [
      'export function reviewTarget(value) {',
      '  const checksum = Number(value) || 0;',
      '  return reviewTarget(value);',
      '}',
      'export function unchangedHelper() {',
      "  return 'fixture-unchanged';",
      '}',
    ].join('\n'),
  },
  'src/other.js': {
    head: [
      'export function otherTarget(value) {',
      '  const limit = value || 1;',
      '  return otherTarget(limit);',
      '}',
      'export function extraSkip() {',
      "  return 'skipped';",
      '}',
    ].join('\n'),
    base: [
      'export function otherTarget(value) {',
      '  const limit = value || 1;',
      '  return otherTarget(value);',
      '}',
      'export function extraSkip() {',
      "  return 'skipped';",
      '}',
    ].join('\n'),
  },
};
const FIXTURE_SPANS = {
  'src/service.js': { reviewTarget: [1, 4], unchangedHelper: [5, 7] },
  'src/other.js': { otherTarget: [1, 4], extraSkip: [5, 7] },
};

async function shell(command, cwd) {
  const { stdout } = await promisify(nodeExecFile)('bash', ['-c', command], {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

function mockedHostChild(output) {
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

async function buildIntegrationFixture({ files = FIXTURE_FILES } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ocr-phase-a-integration-'));
  const seed = join(root, 'origin-seed');
  const target = join(root, 'target');
  fs.mkdirSync(join(seed, 'src'), { recursive: true });
  for (const [path, sides] of Object.entries(files)) {
    fs.writeFileSync(join(seed, path), `${sides.base}\n`);
  }
  await shell('git init -q -b master && git add -A && git commit -q -m base', seed);
  await shell('git clone -q --no-local "$PWD/origin-seed" target', root);
  for (const [path, sides] of Object.entries(files)) {
    fs.writeFileSync(join(target, path), `${sides.head}\n`);
  }
  await shell('git commit -qam head', target);
  return {
    root,
    target,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function codegraphSandboxMock({
  files = FIXTURE_FILES,
  spans = FIXTURE_SPANS,
} = {}) {
  const rangeOutputFor = (side, path, name) => {
    const [startLine, endLine] = spans[path][name];
    const lines = (side === 'head' ? files[path].head : files[path].base).split('\n');
    const body = lines.slice(startLine - 1, endLine)
      .map((content, index) => `${startLine + index}\t${content}`)
      .join('\n');
    return `**${name}** (function)\n**Location:** ${path}:${startLine}\n\`\`\`js\n${body}\n\`\`\`\n`;
  };
  const inventoryFor = path => Object.keys(spans[path])
    .map(name => `- \`${name}\` (function) (value) — :${spans[path][name][0]}\n`)
    .join('');
  const impactFor = (side, path, name) => JSON.stringify({
    symbol: name,
    targets: [{
      name, kind: 'function', filePath: path, startLine: 1,
      id: `function:${side}-${name}`,
    }],
    definitions: [{
      definition: {
        name, kind: 'function', filePath: path, startLine: 1,
        id: `function:${side}-${name}`,
      },
      roots: [`function:${side}-${name}`],
      affected: [],
      edges: [],
    }],
  });

  const impactCalls = [];
  const runCommand = async (_cliPath, args, options) => {
    const side = options.snapshot.side;
    const fileArg = args.includes('--file') ? args[args.indexOf('--file') + 1] : args[args.indexOf('-f') + 1];
    if (args[0] === 'init') return { status: 'complete', stdout: '', reason: null, cleanupComplete: true };
    if (args[0] === 'node' && args.includes('--symbols-only')) {
      return { status: 'complete', stdout: inventoryFor(fileArg), reason: null, cleanupComplete: true };
    }
    if (args[0] === 'node') {
      return { status: 'complete', stdout: rangeOutputFor(side, fileArg, args[1]), reason: null, cleanupComplete: true };
    }
    if (args[0] === 'impact') {
      impactCalls.push({ side, name: args[1], file: fileArg });
      return { status: 'complete', stdout: impactFor(side, fileArg, args[1]), reason: null, cleanupComplete: true };
    }
    throw new Error(`unexpected CodeGraph command: ${args[0]}`);
  };
  return {
    runCommand,
    impactCalls,
    assertedCalls: () => {
      // Every changed symbol got impact analysis on both sides; CodeGraph
      // output for unchanged symbols (unchangedHelper, extraSkip) never
      // reached the model: the sandbox emitted them but nothing else ran.
      assert.deepEqual(impactCalls.map(call => `${call.side}\0${call.name}`).sort(), [
        'base\0otherTarget',
        'base\0reviewTarget',
        'head\0otherTarget',
        'head\0reviewTarget',
      ]);
    },
  };
}

test('production-equivalent offline integration: real context generation drives authorized evidence to the mock host', { timeout: 90_000 }, async () => {
  const rulesPath = new URL('../config/markdown-review-rules.json', import.meta.url);
  const rulePath = rulesPath.pathname ?? rulesPath.href.replace('file://', '');
  const contextGenerationCalls = [];
  const fixture = await buildIntegrationFixture();
  try {
    // --- Actual Review Context Generation (real production functions, real git) ---
    const headRev = (await shell('git rev-parse HEAD', fixture.target)).trim();
    contextGenerationCalls.push('resolveReviewSnapshots');
    const snapshots = await resolveReviewSnapshots({
      baseRef: 'master',
      commitSha: headRev,
      cwd: fixture.target,
    });
    contextGenerationCalls.push('ocr-delegate-preview(REAL_CLI)');
    const { stdout: previewOutput } = await promisify(nodeExecFile)('ocr', [
      'delegate', 'preview', '--format', 'json',
      '--rule', rulePath,
      '--from', snapshots.baseTipSha,
      '--to', snapshots.headSha,
    ], { cwd: fixture.target, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    const preview = JSON.parse(previewOutput);

    contextGenerationCalls.push('readChangedFiles');
    const changedFiles = await readChangedFiles({ snapshots, cwd: fixture.target });
    const ruleDigest = createHash('sha256').update(fs.readFileSync(rulePath)).digest('hex');
    contextGenerationCalls.push('validateBoundPreview');
    const selection = validateBoundPreview({ preview, snapshots, changedFiles, ruleDigest });
    assert.equal(selection.complete, true, JSON.stringify(selection));
    assert.deepEqual(selection.reviewableFiles, [
      { path: 'src/other.js', status: 'modified' },
      { path: 'src/service.js', status: 'modified' },
    ]);
    assert.deepEqual(changedFiles.map(file => ({
      path: file.path, status: file.status, insertions: file.insertions, deletions: file.deletions,
    })), [
      { path: 'src/other.js', status: 'modified', insertions: 1, deletions: 1 },
      { path: 'src/service.js', status: 'modified', insertions: 1, deletions: 1 },
    ]);

    contextGenerationCalls.push('buildInternalReviewContext');
    const context = await buildInternalReviewContext({
      selection,
      snapshots,
      changedFiles,
      ruleDigest,
      baseRef: 'master',
      commitSha: snapshots.headSha,
      rulePath,
      cwd: fixture.target,
    });
    // Canonical Change Records from the real git diff: one add + one delete
    // record per file, and both changed-line contents bind the claimed symbol.
    assert.equal(context.internalContext.records.length, 4);
    for (const record of context.internalContext.records) {
      assert.equal(record.kind === 'add' || record.kind === 'delete', true);
      assert.equal(record.line, 3);
      assert.equal(/reviewTarget|otherTarget/.test(record.content), true, record.content);
    }
    // Production legacy context carries no symbols inventory (F-003).
    assert.equal('symbols' in context.legacyContext, false);
    assert.deepEqual(Object.keys(context.legacyContext).sort(), [
      'base_ref', 'commit_sha', 'diff', 'excluded_files', 'reviewable_files', 'rules',
    ]);

    // Fixture integrity: the sandbox mock below emits content derived from the
    // real git blobs (verified here with real git, not assumed).
    for (const side of ['base', 'head']) {
      const commitSha = side === 'base' ? snapshots.mergeBaseSha : snapshots.headSha;
      for (const [path, sides] of Object.entries(FIXTURE_FILES)) {
        const blob = await shell(`git cat-file blob ${commitSha}:${path}`, fixture.target);
        assert.equal(blob, `${sides[side]}\n`, `${side}:${path}`);
      }
    }

    // --- CodeGraph Structural Analysis: real buildStructuralContext with real
    // git tree/blob readers; only the pinned sandbox generation edge is mocked. ---
    const sandbox = codegraphSandboxMock();
    const structural = await buildStructuralContext({
      context,
      root: fixture.target,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      isolationProbe: async () => ({ status: 'complete', stdout: '', reason: null, cleanupComplete: true }),
      runCommand: sandbox.runCommand,
    });
    assert.equal(structural.available, true, JSON.stringify(structural.statusByFile));
    assert.equal(structural.status, 'complete');
    assert.equal(structural.reason, null);
    assert.equal(structural.cleanupComplete, true);
    const symbolRecords = structural.evidenceRecords.filter(record => record.kind === 'symbol');
    assert.equal(symbolRecords.length, 4);
    // T-19: every symbol record must be one of the actually changed symbols;
    // the unchanged-region symbols listed by the inventory (unchangedHelper,
    // extraSkip) were never adopted.
    assert.deepEqual(symbolRecords.map(record => record.symbol.name).sort(), [
      'otherTarget', 'otherTarget', 'reviewTarget', 'reviewTarget',
    ]);
    for (const record of symbolRecords) {
      assert.equal(record.snapshot.commitSha, record.snapshot.side === 'head'
        ? snapshots.headSha
        : snapshots.mergeBaseSha);
      assert.equal(record.location.startLine, 1);
      assert.equal(record.location.endLine, 4);
      assert.equal(record.role, 'changed');
      assert.equal(record.certainty, 'observed');
    }
    sandbox.assertedCalls();

    // --- Phase A Compilation (real): evidence authorized from canonical
    // change records without any symbols inventory. ---
    const prepared = preparePhaseACompilation({
      requestedMode: 'enabled',
      routingMode: 'enforce',
      routingAuthorized: true,
      context,
      structuralContext: structural,
    });
    assert.equal(prepared.actualMode, 'codegraph');
    assert.equal(prepared.acceptedEvidenceCount, 4);
    assert.equal(prepared.droppedEvidenceCount, 0);
    assert.equal(prepared.reason, 'none');

    // --- Batch Plan Compilation + Validation (real, same evidence array — F-001). ---
    const limits = {
      ...resolveBatchLimits({ ANTIGRAVITY_MAX_FILES_PER_BATCH: '1' }),
      maxPromptBytes: 60_000,
    };
    const prNumber = 42;
    const compiledPlan = compileReviewBatches({
      context,
      evidence: prepared.evidence,
      limits,
      prNumber,
    });
    assert.equal(compiledPlan.coverage.complete, true, JSON.stringify(compiledPlan.diagnostics));
    assert.equal(compiledPlan.batches.length, 2);
    assert.deepEqual(compiledPlan.batches.map(batch => batch.files[0]).sort(), [
      'src/other.js', 'src/service.js',
    ]);
    const planValidation = validateBatchPlan({
      context,
      batches: compiledPlan.batches,
      evidence: prepared.evidence,
      limits,
      prNumber,
    });
    assert.equal(planValidation.complete, true, JSON.stringify(planValidation));

    // All four accepted evidence records were authorized (accepted 4 /
    // dropped 0 above). Projecting each record into a model-visible claim
    // strips the snapshot side, so the base+head authorizations of the same
    // symbol collapse into one unique claim per changed symbol
    // (duplicate-claim collapse). The diagnostics must therefore measure the
    // exact partition without subtraction: 4 authorized claims, 2 collapses,
    // and 2 unique claims included in the model prompts — in particular no
    // EVIDENCE_BUDGET_DROPPED and no authorization losses.
    assert.deepEqual(compiledPlan.diagnostics, [
      { code: 'EVIDENCE_AUTHORIZED', count: 4 },
      { code: 'EVIDENCE_DEDUPLICATED', count: 2 },
      { code: 'EVIDENCE_INCLUDED_IN_PROMPT', count: 2 },
    ]);

    // --- Batched Review Execution through the real routing/host code with
    // only the Routing Authority and LLM Host boundaries mocked. ---
    const paths = compiledPlan.batches.flatMap(batch => batch.files).sort();
    const routedResults = [];
    const receipts = [];
    const capturedInputs = [];
    const fakeHostResult = JSON.stringify({
      schema_version: '1.0',
      mode: 'review',
      status: 'success',
      coverage: 1,
      findings: [],
      message: '',
    });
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
      reviewable_file_count: paths.length,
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

    function mockedHostChild(output) {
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

    function phaseAAttempt(batch) {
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

    const result = await runBatchedReview({
      context,
      batches: compiledPlan.batches,
      evidence: prepared.evidence,
      prNumber,
      limits,
      onExecutionReceipt: receipt => receipts.push(receipt),
      invokeBatch: async (batch, _index, { recordAttempt }) => {
        const phaseGateResults = [];
        const routed = await runRoutingReview({
          env: {
            DECISION_ROUTING_MODE: 'enforce',
            OCR_CODEGRAPH_PHASE_A_MODE: 'enabled',
            RUNNER_TEMP: '/tmp/run',
          },
          context,
          prompt: batch.prompt,
          phaseAAttempt: phaseAAttempt(batch),
          onPhaseAAttemptReceipt: recordAttempt,
          cwd: '/tmp/review',
          maxRetries: 0,
          expectedBinding,
          repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
          readRoute: async () => ({
            selected_model_id: 'certified-primary',
            selected_strategy: 'deep',
            fallback_models: ['certified-fallback'],
            reviewable_file_count: paths.length,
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
            spawn: () => {
              const child = mockedHostChild(fakeHostResult);
              capturedInputs.push(child);
              return child;
            },
          }),
        });
        routedResults.push({ batch, phaseGateResults });
        assert.equal(routed.status, 'success', JSON.stringify(routed));
        assert.equal(phaseGateResults.length, 1);
        assert.equal(phaseGateResults[0].allowed, true);
        return routed;
      },
    });

    // --- Review Result Aggregation (real). ---
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(result.coverage, 1);
    assert.equal(validateReviewResult({
      expectedReviewableFiles: paths.length,
      expectedReviewablePaths: paths,
      result,
    }).status, 'success');
    assert.equal(capturedInputs.length, 2, 'mock host invoked exactly once per batch');
    assert.equal(receipts.length, 2);

    // --- Mock Host input verification: exact prompt, digest, receipt, and
    // authorized evidence actually included in the prompt. ---
    for (let index = 0; index < compiledPlan.batches.length; index += 1) {
      const batch = compiledPlan.batches[index];
      const child = capturedInputs[index];
      const decoded = JSON.parse(child.input);
      const receipt = receipts[index];
      // Batch binding via the prompt itself: the captured host input must be
      // exactly this batch's compiled prompt (not a different batch's).
      assert.equal(typeof decoded.message.content, 'string');
      const dto = JSON.parse(
        decoded.message.content.match(/<ocr_review_context>\n([\s\S]*?)\n<\/ocr_review_context>/)[1],
      );
      assert.equal(dto.base_ref, 'master');
      assert.equal(dto.commit_sha, snapshots.headSha);
      assert.deepEqual(dto.reviewable_files.map(file => file.path).sort(), batch.files.slice().sort());
      assert.deepEqual(dto.rules.groups.map(group => group.files), [batch.files.slice().sort()]);
      // Evidence included in the prompt: the batch's authorized evidence,
      // already re-projected by the compiler's DTO validation.
      const expectedEntry = {
        kind: 'symbol',
        location: {
          path: batch.files[0],
          startLine: 1,
          endLine: 4,
        },
        symbol: { name: batch.files[0] === 'src/service.js' ? 'reviewTarget' : 'otherTarget' },
        role: 'changed',
        certainty: 'observed',
      };
      const promptEvidence = dto.evidence;
      assert.deepEqual(promptEvidence, [expectedEntry]);
      const prompt = decoded.message.content;
      assert.equal(prompt, batch.prompt);
      assert.equal(Buffer.byteLength(prompt, 'utf8'), batch.promptBytes);
      assert.doesNotMatch(prompt, /# <\/ocr_review_context>|PRIVATE_SOURCE_EVIDENCE_MARKER|INTERNAL_ONLY_MARKER/);
      const digest = createHash('sha256').update(prompt, 'utf8').digest('hex');
      assert.equal(digest, batch.promptSha256);
      // T-19: self-authorization denial — the unchanged-region symbols appear
      // in the prompt only as ordinary diff context lines around the change;
      // they were never impact-analyzed (sandbox.assertedCalls above) and are
      // absent from the model-visible evidence scope.
      assert.equal(
        dto.evidence.some(item =>
          ['unchangedHelper', 'extraSkip'].includes(item?.symbol?.name)),
        false,
      );
      assert.deepEqual(receipt, {
        batchId: batch.id,
        recordIds: batch.recordIds,
        promptSha256: batch.promptSha256,
        attempts: [{ attemptIndex: 1, modelId: 'certified-primary', status: 'success' }],
        status: 'success',
      });
    }

    // --- Acceptance report (maps 1:1 to the required YAML verification block). ---
    const integrationReport = {
      verification: 'OFFLINE_INTEGRATION_VERIFIED',
      realCodegraphRuntime: 'REAL_CODEGRAPH_RUNTIME_NOT_VERIFIED',
      actual_context_generation: true,
      verified_selection: selection.complete,
      canonical_change_records: context.internalContext.records.length === 4,
      manual_legacy_symbols_injection: false,
      structural_evidence: {
        valid_records: symbolRecords.length,
        authorized_records: prepared.acceptedEvidenceCount,
        dropped_records: prepared.droppedEvidenceCount,
        included_in_prompt: true,
      },
      compilation: { status: 'success', batches: compiledPlan.batches.length },
      batch_plan_validation: { status: 'success' },
      batched_review_validation: { status: result.status, coverage: result.coverage },
      routing_authorization: { mode: 'enforce', authorized: true },
      mock_host: { invoked: capturedInputs.length, exact_prompt_verified: true, prompt_digest_verified: true },
      execution_receipts: { complete: true },
      review_result: { status: 'success', coverage: 1 },
      change_coverage: 1,
    };
    assert.deepStrictEqual(integrationReport, {
      verification: 'OFFLINE_INTEGRATION_VERIFIED',
      realCodegraphRuntime: 'REAL_CODEGRAPH_RUNTIME_NOT_VERIFIED',
      actual_context_generation: true,
      verified_selection: true,
      canonical_change_records: true,
      manual_legacy_symbols_injection: false,
      structural_evidence: {
        valid_records: 4,
        authorized_records: 4,
        dropped_records: 0,
        included_in_prompt: true,
      },
      compilation: { status: 'success', batches: 2 },
      batch_plan_validation: { status: 'success' },
      batched_review_validation: { status: 'success', coverage: 1 },
      routing_authorization: { mode: 'enforce', authorized: true },
      mock_host: { invoked: 2, exact_prompt_verified: true, prompt_digest_verified: true },
      execution_receipts: { complete: true },
      review_result: { status: 'success', coverage: 1 },
      change_coverage: 1,
    });
    assert.deepEqual(contextGenerationCalls, [
      'resolveReviewSnapshots',
      'ocr-delegate-preview(REAL_CLI)',
      'readChangedFiles',
      'validateBoundPreview',
      'buildInternalReviewContext',
    ]);
  } finally {
    await fixture.cleanup;
  }
});

// ---------------------------------------------------------------------------
// Deferred gate cases folded into the integration verification: CodeGraph
// analysis requires real routing authorization, regardless of any structural
// context that may exist. The gate must fire before boundary evaluation
// (asserting on the exact code proves the ordering).
// ---------------------------------------------------------------------------
test('deferred integration gate: enabled without routing authorization declines Phase A', () => {
  const cases = [
    { routingMode: 'off', routingAuthorized: true },
    { routingMode: 'enforce', routingAuthorized: undefined },
    { routingMode: 'enforce', routingAuthorized: false },
  ];
  for (const variant of cases) {
    assert.throws(() => preparePhaseACompilation({
      requestedMode: 'enabled',
      // boundary failure would surface instead if the gate ran after
      // structural evaluation, so the exact code pins the gate ordering.
      structuralContext: null,
      ...variant,
    }), error => error instanceof Error && error.message === 'PHASE_A_AUTHORIZATION_REQUIRED');
  }
});

// ---------------------------------------------------------------------------
// E2E-02: an ordinary body change whose changed line carries no symbol token
// (the repoB failure class of the previous validation). Production argument
// construction runs end to end: real git context generation through the real
// ocr CLI, real structural builder, real compilation and batched review; only
// the CodeGraph sandbox protocol edge and the LLM host child are mocked. The
// classification must degrade safely to the standalone Legacy review instead
// of stopping the OCR review — and the Legacy result must stay free of any
// CodeGraph evidence or relation.
// ---------------------------------------------------------------------------
const ORDINARY_BODY_FILES = {
  'src/math.js': {
    head: [
      'export function computeTotal(value) {',
      '  return value * 3;',
      '}',
    ].join('\n'),
    base: [
      'export function computeTotal(value) {',
      '  return value * 2;',
      '}',
    ].join('\n'),
  },
};
const ORDINARY_BODY_SPANS = {
  'src/math.js': { computeTotal: [1, 3] },
};

test('E2E-02 ordinary body change without a token binding degrades to a complete Legacy review', { timeout: 90_000 }, async () => {
  const fixture = await buildIntegrationFixture({ files: ORDINARY_BODY_FILES });
  try {
    const target = fixture.target;
    const headRev = (await shell('git rev-parse HEAD', target)).trim();
    const snapshots = await resolveReviewSnapshots({
      baseRef: 'master',
      commitSha: headRev,
      cwd: target,
    });
    const preview = JSON.parse((await promisify(nodeExecFile)('ocr', [
      'delegate', 'preview', '--format', 'json',
      '--from', snapshots.baseTipSha,
      '--to', snapshots.headSha,
    ], { cwd: target, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })).stdout);
    const changedFiles = await readChangedFiles({ snapshots, cwd: target });
    const ruleDigest = createHash('sha256')
      .update(fs.readFileSync(new URL('../config/markdown-review-rules.json', import.meta.url)))
      .digest('hex');
    const selection = validateBoundPreview({ preview, snapshots, changedFiles, ruleDigest });
    assert.equal(selection.complete, true, JSON.stringify(selection));
    assert.deepEqual(selection.reviewableFiles, [{ path: 'src/math.js', status: 'modified' }]);

    const context = await buildInternalReviewContext({
      selection,
      snapshots,
      changedFiles,
      ruleDigest,
      baseRef: 'master',
      commitSha: snapshots.headSha,
      rulePath: new URL('../config/markdown-review-rules.json', import.meta.url).pathname,
      cwd: target,
    });
    // The changed line itself carries no symbol token: the F-003 false-negative
    // class. Canonical records stay the authority for authorization.
    assert.equal(context.internalContext.records.length, 2);
    for (const record of context.internalContext.records) {
      assert.equal(record.line, 2);
      assert.equal(/value \* [23];/.test(record.content), true, record.content);
      assert.equal(record.content.includes('computeTotal'), false);
    }

    const structural = await buildStructuralContext({
      context,
      root: target,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      isolationProbe: async () => ({ status: 'complete', stdout: '', reason: null, cleanupComplete: true }),
      runCommand: codegraphSandboxMock({
        files: ORDINARY_BODY_FILES,
        spans: ORDINARY_BODY_SPANS,
      }).runCommand,
    });
    assert.equal(structural.available, true, JSON.stringify(structural.statusByFile));
    assert.deepEqual(
      structural.evidenceRecords.filter(record => record.kind === 'symbol')
        .map(record => [record.symbol.name, record.snapshot.side]),
      [['computeTotal', 'head'], ['computeTotal', 'base']],
    );

    // Safe degradation (Outcome B): all symbol claims are not adoptable, no
    // manual injection, and the review continues on the Legacy context alone.
    const prepared = preparePhaseACompilation({
      requestedMode: 'enabled',
      routingMode: 'enforce',
      routingAuthorized: true,
      context,
      structuralContext: structural,
    });
    assert.equal(prepared.actualMode, 'legacy');
    assert.equal(prepared.downgraded, true);
    assert.equal(prepared.reason, 'no_adoptable_structural_evidence');
    assert.deepEqual(prepared.evidence, [], 'no CodeGraph evidence or relation may ride along');
    assert.equal(prepared.notAdoptableEvidenceCount, 2);

    // The standalone Legacy compilation and its full coverage (1.0).
    const limits = {
      ...resolveBatchLimits({ ANTIGRAVITY_MAX_FILES_PER_BATCH: '1' }),
      maxPromptBytes: 60_000,
    };
    const prNumber = 42;
    const compiledPlan = compileReviewBatches({
      context,
      evidence: prepared.evidence,
      limits,
      prNumber,
    });
    assert.equal(compiledPlan.coverage.complete, true, JSON.stringify(compiledPlan.diagnostics));
    assert.deepEqual(compiledPlan.diagnostics, []);
    assert.deepEqual(compiledPlan.batches.map(batch => batch.files).flat(), ['src/math.js']);
    assert.equal(compiledPlan.batches.every(batch => batch.evidence.length === 0), true);
    const planValidation = validateBatchPlan({
      context,
      batches: compiledPlan.batches,
      evidence: prepared.evidence,
      limits,
      prNumber,
    });
    assert.equal(planValidation.complete, true, JSON.stringify(planValidation));

    // Legacy review continuation through the real routing/host code.
    const receipts = [];
    const capturedInputs = [];
    const fakeHostResult = JSON.stringify({
      schema_version: '1.0',
      mode: 'review',
      status: 'success',
      coverage: 1,
      findings: [],
      message: '',
    });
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
      reviewable_file_count: 1,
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
    const result = await runBatchedReview({
      context,
      batches: compiledPlan.batches,
      evidence: prepared.evidence,
      prNumber,
      limits,
      onExecutionReceipt: receipt => receipts.push(receipt),
      invokeBatch: async (batch, _index, { recordAttempt }) => {
        const phaseGateResults = [];
        const routed = await runRoutingReview({
          env: {
            DECISION_ROUTING_MODE: 'enforce',
            OCR_CODEGRAPH_PHASE_A_MODE: 'enabled',
            RUNNER_TEMP: '/tmp/run',
          },
          context,
          prompt: batch.prompt,
          phaseAAttempt: {
            activation: null,
            repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
            snapshots,
            destination: 'antigravity',
            sourceManifestSha256: 'c'.repeat(64),
            batchId: batch.id,
            prompt: batch.prompt,
            promptBytes: batch.promptBytes,
            promptSha256: batch.promptSha256,
          },
          onPhaseAAttemptReceipt: recordAttempt,
          cwd: '/tmp/review',
          maxRetries: 0,
          expectedBinding,
          repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
          readRoute: async () => ({
            selected_model_id: 'certified-primary',
            selected_strategy: 'deep',
            fallback_models: ['certified-fallback'],
            reviewable_file_count: 1,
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
            spawn: () => {
              const child = mockedHostChild(fakeHostResult);
              capturedInputs.push(child);
              return child;
            },
          }),
        });
        assert.equal(routed.status, 'success', JSON.stringify(routed));
        assert.equal(phaseGateResults.length, 1);
        assert.equal(phaseGateResults[0].allowed, true);
        return routed;
      },
    });

    // Legacy review continuation succeeded end to end with full coverage.
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(result.coverage, 1);
    assert.equal(validateReviewResult({
      expectedReviewableFiles: 1,
      expectedReviewablePaths: ['src/math.js'],
      result,
    }).status, 'success');
    assert.equal(capturedInputs.length, 1, 'the legacy review still runs the real host path');
    assert.equal(receipts.length, 1);
    const decoded = JSON.parse(capturedInputs[0].input);
    const dto = JSON.parse(
      decoded.message.content.match(/<ocr_review_context>\n([\s\S]*?)\n<\/ocr_review_context>/)[1]);
    // Legacy degradation keeps the model prompt free of CodeGraph evidence.
    assert.deepEqual(dto.evidence, []);
    const prompt = decoded.message.content;
    assert.doesNotMatch(prompt, /qualifiedName|providerVersion|symbolInventory/);
    const legacyDiffLine = prompt.includes('return value * 3;');
    assert.equal(legacyDiffLine, true, 'the legacy diff is the review source');
  } finally {
    await fixture.cleanup;
  }
});

// ---------------------------------------------------------------------------
// E2E-03: a verified security violation inside the structural claims stops the
// review terminally — the production chain never reaches the LLM host.
// ---------------------------------------------------------------------------
test('E2E-03 tampered structural claim stops the chain terminally with zero host invocations', { timeout: 90_000 }, async () => {
  const fixture = await buildIntegrationFixture();
  try {
    const target = fixture.target;
    const headRev = (await shell('git rev-parse HEAD', target)).trim();
    const snapshots = await resolveReviewSnapshots({
      baseRef: 'master',
      commitSha: headRev,
      cwd: target,
    });
    const preview = JSON.parse((await promisify(nodeExecFile)('ocr', [
      'delegate', 'preview', '--format', 'json',
      '--from', snapshots.baseTipSha,
      '--to', snapshots.headSha,
    ], { cwd: target, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })).stdout);
    const changedFiles = await readChangedFiles({ snapshots, cwd: target });
    const ruleDigest = createHash('sha256')
      .update(fs.readFileSync(new URL('../config/markdown-review-rules.json', import.meta.url)))
      .digest('hex');
    const selection = validateBoundPreview({ preview, snapshots, changedFiles, ruleDigest });
    assert.equal(selection.complete, true, JSON.stringify(selection));

    const context = await buildInternalReviewContext({
      selection,
      snapshots,
      changedFiles,
      ruleDigest,
      baseRef: 'master',
      commitSha: snapshots.headSha,
      rulePath: new URL('../config/markdown-review-rules.json', import.meta.url).pathname,
      cwd: target,
    });
    const structural = await buildStructuralContext({
      context,
      root: target,
      imageIdentity: `sha256:${'d'.repeat(64)}`,
      isolationProbe: async () => ({ status: 'complete', stdout: '', reason: null, cleanupComplete: true }),
      runCommand: codegraphSandboxMock().runCommand,
    });
    assert.equal(structural.available, true);
    assert.equal(structural.cleanupComplete, true);

    // Simulate the evidence-channel tamper window: one claim moves its scope
    // while everything else stays honest. The claim then lies about its place
    // in the verified selection, which is a verified security violation.
    const tampered = {
      ...structural,
      evidenceRecords: structural.evidenceRecords.map(record =>
        record.kind === 'symbol' && record.symbol.name === 'reviewTarget'
          ? { ...record, location: { ...record.location, path: 'src/ghost.js' } }
          : record),
    };
    // Production chain order (engine.yml): prepare → compile → batch review.
    // A security-classified claim must stop the chain at prepare before any
    // later production step runs, giving the host zero invocations.
    const executedSteps = [];
    try {
      const prepared = preparePhaseACompilation({
        requestedMode: 'enabled',
        routingMode: 'enforce',
        routingAuthorized: true,
        context,
        structuralContext: tampered,
      });
      executedSteps.push('prepare', prepared.actualMode);
    } catch (error) {
      // engine.yml catches the terminal code at step level; nothing after
      // prepare runs.
      assert.equal(error.message, 'PHASE_A_EVIDENCE_SCOPE_INVALID');
    }
    assert.deepEqual(executedSteps, []);
  } finally {
    await fixture.cleanup;
  }
});
