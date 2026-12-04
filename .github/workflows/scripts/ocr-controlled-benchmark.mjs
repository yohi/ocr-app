import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStructuralContext } from './build-structural-context.mjs';
import {
  compileOfflineReviewBatches,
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

function reconstructPatch(diff, path) {
  const oldLines = new Map();
  const newLines = new Map();
  const lines = diff.split(/\r?\n/);
  let oldLine = 0;
  let newLine = 0;
  let active = false;
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      active = true;
      continue;
    }
    if (!active || line.startsWith('rename ') || line.startsWith('similarity ')) continue;
    if (line.startsWith(' ')) {
      oldLines.set(oldLine++, line.slice(1));
      newLines.set(newLine++, line.slice(1));
    } else if (line.startsWith('-')) {
      oldLines.set(oldLine++, line.slice(1));
    } else if (line.startsWith('+')) {
      newLines.set(newLine++, line.slice(1));
    } else if (line.length > 0 && !line.startsWith('\\')) {
      active = false;
    }
  }
  const render = map => {
    const maxLine = Math.max(1, ...map.keys());
    const output = [];
    for (let line = 1; line <= maxLine; line += 1) {
      output.push(map.get(line) ?? `// synthetic unchanged context ${line}`);
    }
    return output.join('\n') + '\n';
  };
  const before = render(oldLines);
  const after = render(newLines);
  return { before: `// ${path}\n${before}`, after: `// ${path}\n${after}` };
}

function supplementaryFiles(fixture) {
  const files = {};
  if (fixture.syntheticChange.unchangedCaller) {
    files['src/api/login.js'] = [
      "import { findSession } from '../session/lookup.js';",
      'export function login(id) {',
      '  const session = findSession(id);',
      '  if (!session) return createSession(id);',
      '  return session;',
      '}',
      '',
    ].join('\n');
  }
  if (fixture.syntheticChange.relatedTest) {
    files['test/parse-list.test.js'] = [
      "import { parseList } from '../src/parse-list.js';",
      "assert.deepEqual(parseList(''), []);",
      '',
    ].join('\n');
  }
  if (fixture.syntheticChange.oldPath) {
    files['src/auth/routes.js'] = [
      "import { verifySession } from './verifySession.js';",
      'export function authenticatedRoute(token, session) {',
      '  return verifySession(token, session);',
      '}',
      '',
    ].join('\n');
  }
  if (fixture.scenario === 'deletion') {
    files['src/auth-entry.js'] = [
      "import { parseLegacyToken } from './legacy-token.js';",
      'export function authenticate(value) {',
      '  return parseLegacyToken(value);',
      '}',
      '',
    ].join('\n');
  }
  return files;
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

export async function prepareSyntheticFixtures({ destination } = {}) {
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
    const truth = JSON.parse(await readFile(join(fixtureRoot, filename), 'utf8'));
    const repository = join(outputRoot, truth.fixtureId);
    await mkdir(repository, { recursive: true });
    await git(repository, ['init', '--quiet', '--template=', '--initial-branch=main']);
    await git(repository, ['config', 'core.hooksPath', '/dev/null']);

    const changed = truth.syntheticChange;
    const changedPath = changed.newPath ?? changed.path;
    if (!SAFE_PATH(changedPath) || (changed.oldPath && !SAFE_PATH(changed.oldPath))) {
      throw new Error('SYNTHETIC_CHANGED_PATH_INVALID');
    }
    const patch = reconstructPatch(changed.diff, changedPath);
    const basePath = changed.oldPath ?? changedPath;
    await mkdir(dirname(join(repository, basePath)), { recursive: true });
    await writeFile(join(repository, basePath), patch.before, { mode: 0o644 });
    for (const [path, content] of Object.entries(supplementaryFiles(truth))) {
      await mkdir(dirname(join(repository, path)), { recursive: true });
      await writeFile(join(repository, path), content, { mode: 0o644 });
    }
    const baseSha = await commit(repository, 'synthetic base snapshot', FIXED_DATE);

    if (changed.oldPath && changed.newPath) {
      await rm(join(repository, changed.oldPath), { force: true });
    }
    if (truth.syntheticChange.scenario !== 'deletion') {
      await mkdir(dirname(join(repository, changedPath)), { recursive: true });
      await writeFile(join(repository, changedPath), patch.after, { mode: 0o644 });
    } else {
      await rm(join(repository, changedPath), { force: true });
    }
    const headSha = await commit(repository, 'synthetic head snapshot', FIXED_DATE);
    const mergeBaseSha = await git(repository, ['merge-base', baseSha, headSha]);
    const baseTipSha = baseSha;
    if (mergeBaseSha !== baseSha || baseTipSha !== baseSha) {
      throw new Error('SYNTHETIC_SNAPSHOT_IDENTITY_INVALID');
    }
    prepared.push({
      fixtureId: truth.fixtureId,
      repository,
      changedPath,
      snapshots: { baseTipSha, mergeBaseSha, headSha },
      truth: deepFreeze(truth),
    });
  }
  for (const fixture of prepared) {
    const built = await buildFixtureContexts(fixture);
    fixture.selection = Object.freeze({
      reviewableFiles: Object.freeze(built.internalContext.verifiedSelection.reviewableFiles),
      excludedFiles: Object.freeze(built.internalContext.verifiedSelection.excludedFiles),
    });
    fixture.canonicalChangeRecords = Object.freeze(built.internalContext.records);
    fixture.relatedContextPaths = Object.freeze(
      Object.keys(supplementaryFiles(fixture.truth)).sort(),
    );
    Object.freeze(fixture.snapshots);
    Object.freeze(fixture);
  }
  const manifest = {
    schemaVersion: 1,
    fixtures: prepared.map(({
      fixtureId, changedPath, snapshots, selection, canonicalChangeRecords, relatedContextPaths, truth,
    }) => ({
      fixtureId,
      changedPath,
      snapshots,
      selection,
      canonicalChangeRecords,
      relatedContextPaths,
      truthDigest: sha256(JSON.stringify(truth)),
    })),
  };
  const manifestDigest = sha256(JSON.stringify(manifest));
  let pinnedManifest;
  try {
    pinnedManifest = JSON.parse(await readFile(join(FIXTURE_DIRECTORY, 'git-snapshots.manifest'), 'utf8'));
  } catch {
    throw new Error('SYNTHETIC_FIXTURE_MANIFEST_UNAVAILABLE');
  }
  if (
    pinnedManifest.manifestDigest !== manifestDigest ||
    JSON.stringify(pinnedManifest.manifest) !== JSON.stringify(manifest)
  ) throw new Error('SYNTHETIC_FIXTURE_MANIFEST_MISMATCH');
  const fixtures = Object.freeze(prepared);
  preparedFixtureSets.set(fixtures, manifestDigest);
  return { fixtures, manifest, manifestDigest };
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
    preparedFixtureSets.get(fixtures) !== fixtureManifestDigest ||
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
    const compiled = compileOfflineReviewBatches({
      context: built,
      evidence,
      prNumber: 1,
    });
    if (!compiled.coverage?.complete || structural.cleanupComplete === false) {
      throw new Error('BENCHMARK_CANDIDATE_CONTEXT_INVALID');
    }
    const semanticEvidenceUsed = compiled.batches.some(batch => batch.evidence.length > 0);
    const candidateContextMode = semanticEvidenceUsed ? 'semantic' : 'fallback';
    const baselinePrompt = renderLegacyBaselinePrompt(built.legacyContext);
    const candidatePrompt = compiled.batches.map(batch => batch.prompt).join('\n');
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
    runs,
    modelCalls,
    summary,
  };
}
