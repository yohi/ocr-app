import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStructuralContext } from './build-structural-context.mjs';
import {
  compileBenchmarkReviewBatches,
  renderReviewPrompt,
} from './ocr-review-context-compiler.mjs';
import { readChangedFiles } from './ocr-diff-files.mjs';
import { buildInternalReviewContext } from './prepare-ocr-review-context.mjs';
import { summarizeBenchmark } from './ocr-codegraph-benchmark.mjs';

const execFileAsync = promisify(execFile);
const FIXED_DATE = '2000-01-01T00:00:00.000Z';
const RULE_DIGEST = createHash('sha256').update('synthetic-benchmark-rules-v1').digest('hex');
const mockAdapters = new WeakSet();
const preparedFixtureSets = new WeakMap();
const FIXTURE_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), '../../../fixtures/ocr-codegraph-benchmark');
const SAFE_PATH = value => typeof value === 'string' &&
  value.split('/').every(part => part && part !== '.' && part !== '..') &&
  !value.startsWith('/') && !value.includes('\\') && !/[\u0000-\u001f\u007f]/.test(value);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function compareCodePoints(left, right) {
  const leftPoints = Array.from(left, character => character.codePointAt(0));
  const rightPoints = Array.from(right, character => character.codePointAt(0));
  const sharedLength = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) return leftPoints[index] - rightPoints[index];
  }
  return leftPoints.length - rightPoints.length;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

async function git(cwd, args, extraEnv = {}) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      ...extraEnv,
    },
  });
  return stdout.trim();
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort(compareCodePoints).map(key =>
      `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function validateSourceTree(tree) {
  if (!tree || typeof tree !== 'object' || Array.isArray(tree) || Object.keys(tree).length === 0) {
    throw new Error('SYNTHETIC_SOURCE_TREE_INVALID');
  }
  const files = {};
  for (const path of Object.keys(tree).sort(compareCodePoints)) {
    const content = tree[path];
    if (!SAFE_PATH(path) || typeof content !== 'string' || content.length === 0) {
      throw new Error('SYNTHETIC_SOURCE_TREE_INVALID');
    }
    files[path] = content;
  }
  return files;
}

async function writeSourceTree(repository, tree, { replace = false } = {}) {
  if (replace) {
    const tracked = (await git(repository, ['ls-files', '-z'])).split('\0').filter(Boolean);
    for (const path of tracked) {
      if (!SAFE_PATH(path)) throw new Error('SYNTHETIC_TRACKED_PATH_INVALID');
      await rm(join(repository, path), { force: true });
    }
  }
  for (const [path, content] of Object.entries(tree)) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), content, { mode: 0o644 });
  }
}

async function commit(cwd, message, date) {
  await git(cwd, ['add', '--all']);
  await git(cwd, [
    '-c', 'user.name=Synthetic Benchmark',
    '-c', 'user.email=benchmark@example.invalid',
    '-c', `commit.gpgsign=false`,
    '-c', 'core.hooksPath=/dev/null',
    'commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', message,
  ], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(cwd, ['rev-parse', 'HEAD']);
}

export async function buildSyntheticFixtureSet({ destination } = {}) {
  if (typeof destination !== 'string') {
    throw new TypeError('SYNTHETIC_FIXTURE_INPUT_INVALID');
  }
  const outputRoot = resolve(destination);
  if ((await readdir(outputRoot)).length !== 0) {
    throw new Error('SYNTHETIC_FIXTURE_DESTINATION_NOT_EMPTY');
  }
  const fixtureRoot = FIXTURE_DIRECTORY;
  const files = (await readdir(fixtureRoot)).filter(file => /^\d{2}-.+\.json$/.test(file)).sort();
  if (files.length !== 8) throw new Error('SYNTHETIC_FIXTURE_SET_INVALID');

  const prepared = [];
  for (const filename of files) {
    const fixtureData = JSON.parse(await readFile(join(fixtureRoot, filename), 'utf8'));
    const { sources: sourceInput, ...truthInput } = fixtureData;
    const sourceTrees = {
      base: validateSourceTree(sourceInput?.base),
      head: validateSourceTree(sourceInput?.head),
    };
    deepFreeze(sourceTrees);
    const truth = deepFreeze(truthInput);
    const repository = join(outputRoot, truth.fixtureId);
    await mkdir(repository, { recursive: true });
    await git(repository, ['init', '--quiet', '--template=', '--initial-branch=main']);
    await git(repository, ['config', 'core.hooksPath', '/dev/null']);
    await writeSourceTree(repository, sourceTrees.base);
    const baseSha = await commit(repository, 'synthetic base snapshot', FIXED_DATE);
    await writeSourceTree(repository, sourceTrees.head, { replace: true });
    const headSha = await commit(repository, 'synthetic head snapshot', FIXED_DATE);
    const mergeBaseSha = await git(repository, ['merge-base', baseSha, headSha]);
    const baseTipSha = baseSha;
    if (mergeBaseSha !== baseSha || baseTipSha !== baseSha) {
      throw new Error('SYNTHETIC_SNAPSHOT_IDENTITY_INVALID');
    }
    prepared.push({
      fixtureId: truth.fixtureId,
      repository,
      sourceTrees,
      snapshots: { baseTipSha, mergeBaseSha, headSha },
      truth,
    });
  }
  for (const fixture of prepared) {
    const built = await buildFixtureContexts(fixture);
    fixture.selection = Object.freeze({
      reviewableFiles: Object.freeze(built.internalContext.verifiedSelection.reviewableFiles),
      excludedFiles: Object.freeze(built.internalContext.verifiedSelection.excludedFiles),
    });
    fixture.canonicalChangeRecords = Object.freeze(built.internalContext.records);
    fixture.changedPath = built.internalContext.verifiedSelection.reviewableFiles[0]?.path;
    fixture.relatedContextPaths = Object.freeze(Object.keys(fixture.sourceTrees.base)
      .filter(path => /\.(?:[cm]?js|jsx|tsx?)$/.test(path) &&
        fixture.sourceTrees.base[path] === fixture.sourceTrees.head[path])
      .sort(compareCodePoints));
    fixture.changedPaths = Object.freeze(
      [...new Set(fixture.canonicalChangeRecords.map(record => record.path))].sort(compareCodePoints),
    );
    fixture.sourceTreeDigest = sha256(stableJson(fixture.sourceTrees));
    Object.freeze(fixture.snapshots);
    Object.freeze(fixture.sourceTrees);
    Object.freeze(fixture);
  }
  const manifest = {
    schemaVersion: 1,
    fixtures: prepared.map(({
      fixtureId, snapshots, selection, canonicalChangeRecords, relatedContextPaths, sourceTrees, truth,
    }) => ({
      fixtureId,
      snapshots,
      selection,
      canonicalChangeRecords,
      relatedContextPaths,
      sourceTreeDigest: sha256(stableJson(sourceTrees)),
      truthDigest: sha256(stableJson(truth)),
    })),
  };
  const manifestDigest = sha256(JSON.stringify(manifest));
  return { fixtures: Object.freeze(prepared), manifest, manifestDigest };
}

export async function prepareSyntheticFixtures({ destination } = {}) {
  const generated = await buildSyntheticFixtureSet({ destination });
  let pinnedManifest;
  try {
    pinnedManifest = JSON.parse(await readFile(join(FIXTURE_DIRECTORY, 'git-snapshots.manifest'), 'utf8'));
  } catch {
    throw new Error('SYNTHETIC_FIXTURE_MANIFEST_UNAVAILABLE');
  }
  if (
    pinnedManifest.manifestDigest !== generated.manifestDigest ||
    JSON.stringify(pinnedManifest.manifest) !== JSON.stringify(generated.manifest)
  ) throw new Error('SYNTHETIC_FIXTURE_MANIFEST_MISMATCH');
  preparedFixtureSets.set(generated.fixtures, {
    manifestDigest: generated.manifestDigest,
    truthDigests: new Map(generated.manifest.fixtures.map(item => [item.fixtureId, item.truthDigest])),
  });
  return generated;
}

export function applyOwnerConfirmedTruth({ fixtures, fixtureManifestDigest, approval } = {}) {
  const prepared = preparedFixtureSets.get(fixtures);
  const keys = approval && typeof approval === 'object' ? Object.keys(approval).sort() : [];
  const truthDigests = Array.isArray(approval?.fixtureTruthDigests)
    ? approval.fixtureTruthDigests
    : [];
  const approvalIds = new Set();
  let valid = Boolean(
    prepared &&
    prepared.manifestDigest === fixtureManifestDigest &&
    approval?.schemaVersion === 1 &&
    approval?.task === 'CODEGRAPH_PHASE_A_LOCAL_OLLAMA_LIVE_BENCHMARK' &&
    approval?.scope === 'benchmark-scoring-only; this record is not model-execution authorization' &&
    approval?.fixtureManifestDigest === fixtureManifestDigest &&
    fixtures.length === 8 &&
    keys.join(',') === 'fixtureManifestDigest,fixtureTruthDigests,ownerApproval,schemaVersion,scope,task' &&
    approval?.ownerApproval &&
    Object.keys(approval.ownerApproval).sort().join(',') === 'basis,truthReapprovalRequired' &&
    approval.ownerApproval.basis === 'Human Owner authorization in CODEGRAPH_PHASE_A_LOCAL_OLLAMA_LIVE_BENCHMARK task instruction' &&
    approval.ownerApproval.truthReapprovalRequired === false &&
    truthDigests.length === 8,
  );
  for (const item of truthDigests) {
    if (
      !item ||
      Object.keys(item).sort().join(',') !== 'fixtureId,truthDigest' ||
      typeof item.fixtureId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.truthDigest ?? '') ||
      approvalIds.has(item.fixtureId) ||
      prepared?.truthDigests.get(item.fixtureId) !== item.truthDigest
    ) valid = false;
    else approvalIds.add(item.fixtureId);
  }
  if (!valid || fixtures.some(fixture => !approvalIds.has(fixture.fixtureId))) {
    throw new Error('BENCHMARK_TRUTH_APPROVAL_INVALID');
  }
  const approvedFixtures = Object.freeze(fixtures.map(fixture => Object.freeze({
    ...fixture,
    truth: deepFreeze({ ...fixture.truth, reviewStatus: 'owner-confirmed' }),
  })));
  preparedFixtureSets.set(approvedFixtures, prepared);
  return approvedFixtures;
}

export function verifyBenchmarkAuthorization() {
  return { allowed: false, reason: 'BENCHMARK_OWNER_AUTHORITY_UNAVAILABLE' };
}

export function createMockBenchmarkAdapter({ status = 'unexecuted', reason = 'MOCK_ONLY' } = {}) {
  if (!['success', 'failed', 'unexecuted'].includes(status) || typeof reason !== 'string') {
    throw new Error('MOCK_ADAPTER_CONFIGURATION_INVALID');
  }
  const adapter = Object.freeze({ kind: 'mock', status, reason });
  mockAdapters.add(adapter);
  return adapter;
}

async function buildFixtureContexts(fixture) {
  const changedFiles = await readChangedFiles({
    snapshots: fixture.snapshots,
    cwd: fixture.repository,
  });
  const reviewableFiles = fixture.truth.reviewableFiles.map(file => ({
    ...file,
    status: changedFiles.find(changed => changed.path === file.path)?.status ?? file.status,
  }));
  const runCommand = async (command, args, options = {}) => {
    if (command === 'ocr') {
      return JSON.stringify({ schema_version: '1', groups: [] });
    }
    return git(options.cwd ?? fixture.repository, args);
  };
  const context = await buildInternalReviewContext({
    selection: fixture.selection
      ? {
        complete: true,
        reviewableFiles: fixture.selection.reviewableFiles,
        excludedFiles: fixture.selection.excludedFiles,
      }
      : {
      complete: true,
      reviewableFiles,
      excludedFiles: [],
      },
    snapshots: fixture.snapshots,
    changedFiles,
    ruleDigest: RULE_DIGEST,
    baseRef: 'synthetic-base',
    commitSha: fixture.snapshots.headSha,
    rulePath: 'synthetic-rule.json',
    cwd: fixture.repository,
    runCommand,
  });
  if (
    fixture.canonicalChangeRecords &&
    JSON.stringify(context.internalContext.records) !== JSON.stringify(fixture.canonicalChangeRecords)
  ) throw new Error('BENCHMARK_CHANGE_RECORD_IDENTITY_MISMATCH');
  return { ...context, changedFiles };
}

function promptMetrics(prompt) {
  return {
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    promptSha256: sha256(prompt),
  };
}

function renderLegacyBaselinePrompt(legacyContext) {
  return renderReviewPrompt({
    base_ref: legacyContext.base_ref,
    commit_sha: legacyContext.commit_sha,
    reviewable_files: legacyContext.reviewable_files,
    excluded_files: legacyContext.excluded_files,
    rules: legacyContext.rules,
    diff: legacyContext.diff,
    evidence: [],
  }, 1);
}

function makeRun({
  fixture, method, repeat, modelId, status, prompt, reason, structural, contextMode,
}) {
  return {
    runId: `${fixture.fixtureId}-${method}-r${repeat}`,
    fixtureId: fixture.fixtureId,
    snapshotId: fixture.snapshots.headSha,
    snapshotIdentity: { ...fixture.snapshots },
    method,
    repeat,
    requestedModelId: modelId,
    actualAttemptedModelIds: [],
    fallbackModelIds: [],
    status,
    truthIsolationVerified: true,
    ...(method === 'candidate' ? {
      structuralStatus: structural.status,
      structuralReason: structural.reason ?? null,
      contextMode,
    } : {}),
    ...promptMetrics(prompt),
    inputTokens: null,
    outputTokens: null,
    modelCalls: 0,
    retries: null,
    rateLimits: null,
    elapsedMs: null,
    costUsd: null,
    findings: [],
    findingReviews: [],
    ...(reason ? { failureReason: /^[A-Z0-9_]{1,128}$/.test(reason) ? reason : 'MOCK_RUN_FAILED' } : {}),
  };
}

export async function runControlledBenchmark({
  fixtures,
  fixtureManifestDigest,
  modelId,
  adapter,
  repeats = 1,
} = {}) {
  if (
    !Array.isArray(fixtures) ||
    preparedFixtureSets.get(fixtures)?.manifestDigest !== fixtureManifestDigest ||
    !/^[0-9a-f]{64}$/.test(fixtureManifestDigest ?? '') ||
    typeof modelId !== 'string' ||
    modelId !== 'NOT_APPROVED' ||
    !Number.isSafeInteger(repeats) ||
    repeats < 1 ||
    repeats > 2
  ) throw new Error('BENCHMARK_RUN_INPUT_INVALID');
  if (!adapter || !mockAdapters.has(adapter)) {
    throw new Error('BENCHMARK_MOCK_ADAPTER_REQUIRED');
  }
  if (fixtures.length !== 8) throw new Error('BENCHMARK_FIXTURE_SET_INVALID');

  const plannedComparisonSlots = fixtures.flatMap(fixture =>
    Array.from({ length: repeats }, (_, index) => ({
      fixtureId: fixture.fixtureId,
      snapshotId: fixture.snapshots.headSha,
      repeat: index + 1,
    })));
  const runs = [];
  const fixtureComparisons = [];
  let modelCalls = 0;
  const aggregationTruth = [];
  for (const fixture of fixtures) {
    const built = await buildFixtureContexts(fixture);
    const relatedPath = fixture.truth.scenario === 'deletion'
      ? 'src/auth-entry.js'
      : fixture.truth.syntheticChange.unchangedCaller
        ? 'src/api/login.js'
        : fixture.truth.syntheticChange.relatedTest
          ? 'test/parse-list.test.js'
          : null;
    aggregationTruth.push({
      ...fixture.truth,
      snapshotId: fixture.snapshots.headSha,
      ...(relatedPath ? {
        relatedContext: [{
          path: relatedPath,
          status: 'unchanged',
          content: await readFile(join(fixture.repository, relatedPath), 'utf8'),
        }],
      } : {}),
    });
    const structural = await buildStructuralContext({
      context: built,
      root: fixture.repository,
    });
    const evidence = Array.isArray(structural.evidenceRecords)
      ? structural.evidenceRecords
      : [];
    const compiled = compileBenchmarkReviewBatches({
      context: built,
      evidence,
      benchmarkBinding: {
        fixtureId: fixture.fixtureId,
        manifestDigest: fixtureManifestDigest,
        sourceTreeDigest: fixture.sourceTreeDigest,
      },
      prNumber: 1,
    });
    if (!compiled.coverage?.complete || structural.cleanupComplete === false) {
      throw new Error('BENCHMARK_CANDIDATE_CONTEXT_INVALID');
    }
    const semanticEvidenceUsed = compiled.batches.some(batch => batch.evidence.length > 0);
    const candidateContextMode = semanticEvidenceUsed ? 'semantic' : 'fallback';
    const baselinePrompt = renderLegacyBaselinePrompt(built.legacyContext);
    const candidatePrompt = compiled.batches.map(batch => batch.prompt).join('\n');
    fixtureComparisons.push({
      fixtureId: fixture.fixtureId,
      snapshotId: fixture.snapshots.headSha,
      structuralStatus: structural.status,
      cleanupComplete: structural.cleanupComplete,
      contextMode: candidateContextMode,
      internalEvidenceCount: evidence.length,
      projectedEvidenceCount: compiled.batches.reduce((count, batch) => count + batch.evidence.length, 0),
      candidateBatchCount: compiled.batches.length,
      candidateMaxBatchBytes: Math.max(...compiled.batches.map(batch => batch.promptBytes)),
      changeCoverageComplete: compiled.coverage.complete,
      changeRecordCount: fixture.canonicalChangeRecords.length,
      baselinePromptBytes: Buffer.byteLength(baselinePrompt, 'utf8'),
      candidatePromptBytes: Buffer.byteLength(candidatePrompt, 'utf8'),
      baselinePromptSha256: sha256(baselinePrompt),
      candidatePromptSha256: sha256(candidatePrompt),
      baselineCandidatePromptChanged: baselinePrompt !== candidatePrompt,
    });
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
      for (const [method, prompt] of [
        ['baseline', baselinePrompt],
        ['candidate', candidatePrompt],
      ]) {
        const privateTruth = [
          fixture.truth.ownerNotes,
          ...(fixture.truth.findings ?? []).flatMap(finding => [
            finding.id,
            finding.evidence,
          ]),
        ].filter(value => typeof value === 'string' && value.length > 0);
        if (privateTruth.some(value => prompt.includes(value))) {
          throw new Error('BENCHMARK_TRUTH_LEAK');
        }
        runs.push(makeRun({
          fixture,
          method,
          repeat,
          modelId,
          status: adapter.status === 'success' ? 'unexecuted' : adapter.status,
          prompt,
          reason: adapter.reason,
          structural,
          contextMode: candidateContextMode,
        }));
      }
    }
  }

  const summary = summarizeBenchmark({
    truth: aggregationTruth,
    runs,
    plannedComparisonSlots,
  });
  return {
    fixtureManifestDigest,
    plannedComparisonSlots,
    fixtureComparisons,
    runs,
    modelCalls,
    summary,
  };
}
