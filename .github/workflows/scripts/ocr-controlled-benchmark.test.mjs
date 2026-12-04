import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  prepareSyntheticFixtures,
  runControlledBenchmark,
  createMockBenchmarkAdapter,
  verifyBenchmarkAuthorization,
} from './ocr-controlled-benchmark.mjs';

test('synthetic Git snapshots have stable identities and preserve all eight pending truths', async () => {
  const firstRoot = await mkdtemp(join(tmpdir(), 'ocr-benchmark-first-'));
  const secondRoot = await mkdtemp(join(tmpdir(), 'ocr-benchmark-second-'));
  try {
    const first = await prepareSyntheticFixtures({ destination: firstRoot });
    const second = await prepareSyntheticFixtures({ destination: secondRoot });

    assert.equal(first.fixtures.length, 8);
    assert.equal(first.manifestDigest, second.manifestDigest);
    assert.deepEqual(
      first.fixtures.map(({ fixtureId, snapshots }) => [fixtureId, snapshots]),
      second.fixtures.map(({ fixtureId, snapshots }) => [fixtureId, snapshots]),
    );
    assert.ok(first.fixtures.every(fixture => fixture.truth.reviewStatus === 'pending-owner-confirmation'));
    assert.ok(first.fixtures.every(fixture => fixture.snapshots.mergeBaseSha !== fixture.snapshots.headSha));
    assert.ok(first.fixtures.every(fixture => fixture.canonicalChangeRecords.length > 0));
    assert.ok(first.fixtures.every(fixture => fixture.selection.reviewableFiles.length > 0));
    assert.ok(first.fixtures.some(fixture => fixture.relatedContextPaths.length > 0));
    assert.ok(first.manifest.fixtures.every(fixture => /^[0-9a-f]{64}$/.test(fixture.truthDigest)));
    const truth = JSON.stringify(first.fixtures.map(fixture => fixture.truth));
    for (const fixture of first.fixtures) {
      const source = await readFile(join(fixture.repository, fixture.changedPath), 'utf8').catch(() => '');
      assert.equal(source.includes(truth), false, 'truth must not enter the model source');
    }
  } finally {
    await rm(firstRoot, { recursive: true, force: true });
    await rm(secondRoot, { recursive: true, force: true });
  }
});

test('reproducible snapshot manifest is checked in with its fixture digest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-benchmark-manifest-'));
  try {
    const prepared = await prepareSyntheticFixtures({ destination: root });
    const manifestPath = new URL('../../../fixtures/ocr-codegraph-benchmark/git-snapshots.manifest', import.meta.url);
    const checkedIn = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(checkedIn.manifestDigest, prepared.manifestDigest);
    assert.deepEqual(checkedIn.manifest, prepared.manifest);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('benchmark authorization fails closed without an independently trusted owner verifier', () => {
  assert.deepEqual(verifyBenchmarkAuthorization({}), {
    allowed: false,
    reason: 'BENCHMARK_OWNER_AUTHORITY_UNAVAILABLE',
  });
  assert.equal(verifyBenchmarkAuthorization({
    authorization: { approved: true, modelId: 'provider/model' },
  }).allowed, false);
});

test('controlled runner uses mock adapters only and retains planned failed and unexecuted slots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-benchmark-runner-'));
  try {
    const prepared = await prepareSyntheticFixtures({ destination: root });
    const result = await runControlledBenchmark({
      fixtures: prepared.fixtures,
      fixtureManifestDigest: prepared.manifestDigest,
      modelId: 'NOT_APPROVED',
      adapter: createMockBenchmarkAdapter({ status: 'failed', reason: 'MOCK_FAILURE' }),
    });

    assert.equal(result.modelCalls, 0);
    assert.equal(result.plannedComparisonSlots.length, 8);
    assert.equal(result.runs.length, 16);
    assert.ok(result.runs.every(run => run.status === 'failed'));
    assert.ok(result.runs.every(run => run.actualAttemptedModelIds.length === 0));
    assert.ok(result.runs.filter(run => run.method === 'candidate').every(run =>
      run.contextMode === 'fallback' || run.contextMode === 'semantic'));
    assert.ok(result.runs.every(run => run.promptSha256.length === 64));
    assert.ok(result.runs.every(run => run.inputTokens === null && run.costUsd === null));
    assert.ok(result.runs.every(run => run.truthIsolationVerified === true));
    assert.equal(result.summary.comparison.state, 'unavailable');
    assert.equal(result.summary.truthReview.pendingOwnerConfirmationFixtures, 8);
    await assert.rejects(
      runControlledBenchmark({
        fixtures: prepared.fixtures,
        fixtureManifestDigest: prepared.manifestDigest,
        modelId: 'NOT_APPROVED',
        adapter: { kind: 'mock', review: async () => ({ status: 'success' }) },
      }),
      /BENCHMARK_MOCK_ADAPTER_REQUIRED/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
