import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  prepareSyntheticFixtures,
  runControlledBenchmark,
  createMockBenchmarkAdapter,
  compareCodePoints,
  verifyBenchmarkAuthorization,
} from './ocr-controlled-benchmark.mjs';

async function loadSourceTree(sourceTree, destination) {
  for (const [path, source] of Object.entries(sourceTree)) {
    const file = join(destination, path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, source);
  }
  return path => import(new URL(`file://${join(destination, path)}`).href);
}

test('canonical string ordering compares Unicode code points independently of locale', () => {
  const values = ['\u{1d11e}', '\ue000', '\u00e9', 'e\u0301', 'e'];
  assert.deepEqual([...values].sort(compareCodePoints), [
    'e',
    'e\u0301',
    '\u00e9',
    '\ue000',
    '\u{1d11e}',
  ]);
});

test('synthetic source trees satisfy Base contracts and exhibit only their intended Head regressions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-benchmark-contracts-'));
  try {
    const fixtureRoot = new URL('../../../fixtures/ocr-codegraph-benchmark/', import.meta.url);
    const entries = await Promise.all(
      (await readdir(fixtureRoot))
        .filter(file => /^\d{2}-.+\.json$/.test(file))
        .map(async file => JSON.parse(await readFile(new URL(file, fixtureRoot), 'utf8'))),
    );
    const load = async (fixtureId, side) => {
      const entry = entries.find(item => item.fixtureId === fixtureId);
      return loadSourceTree(entry.sources[side], join(root, fixtureId, side));
    };

    const invoiceBase = await (await load('synthetic-long-function-v1', 'base'))('src/invoice.js');
    const invoiceHead = await (await load('synthetic-long-function-v1', 'head'))('src/invoice.js');
    const invoiceSource = entries.find(item => item.fixtureId === 'synthetic-long-function-v1').sources.base['src/invoice.js'];
    assert.ok(invoiceSource.split('\n').length > 80);
    assert.equal(invoiceBase.calculateInvoice([{ price: 4, quantity: 2 }]).subtotal, 8);
    assert.equal(invoiceHead.calculateInvoice([{ price: 4, quantity: 2 }]).subtotal, 0);

    const deletionBase = await (await load('synthetic-deletion-v1', 'base'))('src/auth-entry.js');
    assert.equal(deletionBase.authenticate('a%20b'), 'a b');
    const deletionHeadSource = entries.find(item => item.fixtureId === 'synthetic-deletion-v1')
      .sources.head['src/legacy-parser.js'];
    assert.match(deletionHeadSource, /^function parseLegacyToken/m);
    assert.doesNotMatch(deletionHeadSource, /^export function parseLegacyToken/m);
    await assert.rejects(
      (await load('synthetic-deletion-v1', 'head'))('src/auth-entry.js'),
      /does not provide an export named 'parseLegacyToken'/,
    );

    const renameBase = await (await load('synthetic-rename-v1', 'base'))('src/auth/routes.js');
    const renameHead = await (await load('synthetic-rename-v1', 'head'))('src/auth/routes.js');
    assert.equal(renameBase.authenticatedRoute({ subject: 'u1' }, { userId: 'u1' }), true);
    assert.equal(renameHead.authenticatedRoute({ subject: 'u1' }, { userId: 'u1' }), false);
    assert.equal(renameHead.authenticatedRoute({ subject: 'u2' }, { userId: 'u1' }), true);

    const callerBase = await (await load('synthetic-unchanged-caller-v1', 'base'))('src/api/login.js');
    const callerHead = await (await load('synthetic-unchanged-caller-v1', 'head'))('src/api/login.js');
    let created = 0;
    const create = id => { created += 1; return { id, created: true }; };
    assert.deepEqual(callerBase.login('missing', create), { id: 'missing', created: true });
    assert.equal(created, 1);
    assert.deepEqual(callerHead.login('missing', create), { id: 'missing' });
    assert.equal(created, 1);

    const cacheBase = await (await load('synthetic-same-file-split-v1', 'base'))('src/cache.js');
    const cacheHead = await (await load('synthetic-same-file-split-v1', 'head'))('src/cache.js');
    cacheBase.writeCache('expired', 'value', 1, 10);
    cacheHead.writeCache('expired', 'value', 1, 10);
    assert.equal(cacheBase.readCache('expired', 20), null);
    assert.equal(cacheHead.readCache('expired', 20), 'value');
    cacheBase.writeCache('refresh', 'value', 10, 10);
    cacheHead.writeCache('refresh', 'value', 10, 10);
    cacheBase.refreshCache('refresh', 20);
    cacheHead.refreshCache('refresh', 20);
    assert.ok(cacheBase.cacheExpiry('refresh') > 20);
    assert.ok(cacheHead.cacheExpiry('refresh') <= 20);

    const controlBase = await (await load('synthetic-normal-control-v1', 'base'))('src/format.js');
    const controlHead = await (await load('synthetic-normal-control-v1', 'head'))('src/format.js');
    assert.equal(controlBase.formatName('  Ada  '), controlHead.formatName('  Ada  '));

    const authBase = await (await load('synthetic-authorization-regression-v1', 'base'))('src/admin/authorize.js');
    const authHead = await (await load('synthetic-authorization-regression-v1', 'head'))('src/admin/authorize.js');
    const untrustedAdminRequest = { body: { isAdmin: true } };
    assert.equal(authBase.canManage({ roles: ['member'] }, untrustedAdminRequest), false);
    assert.equal(authHead.canManage({ roles: ['member'] }, untrustedAdminRequest), true);
    assert.equal(authBase.canManage({ roles: ['admin'] }, { body: {} }), true);

    const listBase = await (await load('synthetic-related-test-contract-v1', 'base'))('src/parse-list.js');
    const listHead = await (await load('synthetic-related-test-contract-v1', 'head'))('src/parse-list.js');
    assert.deepEqual(listBase.parseList(''), []);
    assert.deepEqual(listHead.parseList(''), [undefined]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('eight fixtures declare complete Base and Head source trees without reconstructed filler', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-benchmark-source-trees-'));
  try {
    const prepared = await prepareSyntheticFixtures({ destination: root });
    const fixtureRoot = new URL('../../../fixtures/ocr-codegraph-benchmark/', import.meta.url);
    const fixtureEntries = await Promise.all(
      (await readdir(fixtureRoot))
        .filter(file => /^\d{2}-.+\.json$/.test(file))
        .map(async file => JSON.parse(await readFile(new URL(file, fixtureRoot), 'utf8'))),
    );
    for (const fixture of prepared.fixtures) {
      const entry = fixtureEntries.find(item => item.fixtureId === fixture.fixtureId);
      assert.ok(entry.sources?.base && entry.sources?.head, `${fixture.fixtureId} needs full source trees`);
      if (fixture.fixtureId === 'synthetic-deletion-v1') {
        assert.equal(fixture.selection.reviewableFiles[0].path, 'src/legacy-parser.js');
      }
      for (const side of ['base', 'head']) {
        const sha = side === 'base' ? fixture.snapshots.baseTipSha : fixture.snapshots.headSha;
        const files = execFileSync('git', ['-C', fixture.repository, 'ls-tree', '-r', '--name-only', sha], {
          encoding: 'utf8',
        }).trim().split('\n').filter(Boolean);
        assert.deepEqual(files.sort(), Object.keys(entry.sources[side]).sort(), `${fixture.fixtureId} ${side} tree`);
        for (const path of files.filter(path => /\.(?:js|mjs)$/.test(path))) {
          const source = execFileSync('git', ['-C', fixture.repository, 'show', `${sha}:${path}`], {
            encoding: 'utf8',
          });
          assert.doesNotMatch(source, /synthetic unchanged context/, `${fixture.fixtureId} ${side}:${path}`);
          const checked = execFileSync(process.execPath, ['--input-type=module', '--check'], {
            encoding: 'utf8',
            input: source,
          });
          assert.equal(checked, '');
        }
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
    for (const fixture of first.fixtures) {
      for (const finding of fixture.truth.findings ?? []) {
        const side = finding.anchor.side ?? 'head';
        assert.ok(fixture.canonicalChangeRecords.some(record =>
          record.path === finding.anchor.path &&
          record.side === side &&
          record.line === finding.anchor.startLine &&
          (side === 'head' ? record.kind === 'add' : record.kind === 'delete')),
        `${fixture.fixtureId} ${finding.id} anchor must match its Git change record`);
      }
    }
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

test('an incorrect expected fixture digest is refused before materializing a Git repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-benchmark-wrong-manifest-'));
  try {
    await assert.rejects(prepareSyntheticFixtures({ destination: root, expectedManifestDigest: '0'.repeat(64) }), {
      message: 'SYNTHETIC_FIXTURE_MANIFEST_MISMATCH',
    });
    assert.deepEqual(await readdir(root), []);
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
    assert.equal(result.fixtureComparisons.length, 8);
    assert.equal(result.runs.length, 16);
    assert.ok(result.runs.every(run => run.status === 'failed'));
    assert.ok(result.runs.every(run => run.actualAttemptedModelIds.length === 0));
    assert.ok(result.runs.filter(run => run.method === 'candidate').every(run =>
      run.contextMode === 'fallback' || run.contextMode === 'semantic'));
    assert.ok(result.runs.every(run => run.promptSha256.length === 64));
    assert.ok(result.runs.every(run => run.inputTokens === null && run.costUsd === null));
    assert.ok(result.runs.every(run => run.truthIsolationVerified === true));
    assert.ok(result.fixtureComparisons.every(item =>
      item.changeCoverageComplete === true &&
      item.changeRecordCount > 0 &&
      item.candidateBatchCount >= 1 &&
      item.baselinePromptBytes > 0 &&
      item.candidatePromptBytes > 0 &&
      /^[a-f0-9]{64}$/.test(item.baselinePromptSha256) &&
      /^[a-f0-9]{64}$/.test(item.candidatePromptSha256)));
    assert.ok(result.fixtureComparisons.every(item =>
      item.projectedEvidenceCount === 0 || item.contextMode === 'semantic'));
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
