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

test('owner-confirmed truth is projected without changing fixture truth or manifest identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-benchmark-owner-truth-'));
  try {
    const prepared = await prepareSyntheticFixtures({ destination: root });
    const { applyOwnerConfirmedTruth } = await import('./ocr-controlled-benchmark.mjs');
    assert.equal(typeof applyOwnerConfirmedTruth, 'function');
    const approval = JSON.parse(await readFile(
      new URL('../../../fixtures/ocr-codegraph-benchmark/owner-confirmed-truth.json', import.meta.url),
      'utf8',
    ));

    const approved = applyOwnerConfirmedTruth({
      fixtures: prepared.fixtures,
      fixtureManifestDigest: prepared.manifestDigest,
      approval,
    });

    assert.equal(prepared.manifestDigest, 'ce6ff178d3a4ef62da084a76b771edb14e014ce1c7cbcce155aaed5f57f1a33d');
    assert.equal(approved.length, 8);
    assert.ok(approved.every(fixture => fixture.truth.reviewStatus === 'owner-confirmed'));
    assert.ok(prepared.fixtures.every(fixture => fixture.truth.reviewStatus === 'pending-owner-confirmation'));
    assert.deepEqual(
      approved.map(fixture => fixture.truth.findings),
      prepared.fixtures.map(fixture => fixture.truth.findings),
    );
    const result = await runControlledBenchmark({
      fixtures: approved,
      fixtureManifestDigest: prepared.manifestDigest,
      modelId: 'NOT_APPROVED',
      adapter: createMockBenchmarkAdapter(),
      repeats: 1,
    });
    assert.equal(result.summary.methods.baseline.truthReview.ownerConfirmedFixtures, 8);
    assert.equal(result.summary.methods.candidate.truthReview.ownerConfirmedFixtures, 8);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('owner-confirmed truth rejects a changed or incomplete fixture identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-benchmark-owner-truth-invalid-'));
  try {
    const prepared = await prepareSyntheticFixtures({ destination: root });
    const { applyOwnerConfirmedTruth } = await import('./ocr-controlled-benchmark.mjs');
    assert.equal(typeof applyOwnerConfirmedTruth, 'function');

    assert.throws(() => applyOwnerConfirmedTruth({
      fixtures: prepared.fixtures,
      fixtureManifestDigest: prepared.manifestDigest,
      approval: {
        schemaVersion: 1,
        task: 'CODEGRAPH_PHASE_A_LOCAL_OLLAMA_LIVE_BENCHMARK',
        fixtureManifestDigest: '0'.repeat(64),
        fixtureTruthDigests: [],
      },
    }), /BENCHMARK_TRUTH_APPROVAL_INVALID/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('local Ollama adapter binds the pinned identity and enforces one bounded structured call', async () => {
  const { createOllamaBenchmarkAdapter } = await import('./ocr-benchmark-ollama.mjs');
  assert.equal(typeof createOllamaBenchmarkAdapter, 'function');

  const calls = [];
  const adapter = createOllamaBenchmarkAdapter({
    transport: {
      endpoint: 'http://127.0.0.1:11434',
      modelDigest: async () => 'c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb',
      countInputTokens: async () => 23,
      chat: async request => {
        calls.push(request);
        return {
          model: 'gemma4:e4b',
          done: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schema_version: '1.0',
              mode: 'review',
              status: 'success',
              coverage: 1,
              findings: [],
              message: '',
            }),
          },
          prompt_eval_count: 23,
          eval_count: 7,
          total_duration: 1000000,
          load_duration: 100,
          prompt_eval_duration: 200,
          eval_duration: 300,
        };
      },
    },
  });

  const result = await adapter.review({
    prompt: 'Review only this synthetic patch.',
    allowedPaths: ['src/example.js'],
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'gemma4:e4b');
  assert.equal(calls[0].stream, false);
  assert.equal(calls[0].think, false);
  assert.equal(calls[0].options.num_predict, 4000);
  assert.ok(calls[0].format);
  assert.equal(result.actualModelId, 'gemma4:e4b');
  assert.equal(result.modelDigest, 'c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb');
  assert.equal(result.inputTokens, 23);
  assert.equal(result.outputTokens, 7);
  assert.equal(result.retries, 0);
  assert.equal(result.findings.length, 0);
});

test('local Ollama adapter rejects non-loopback destinations and oversized input before calling', async () => {
  const { createOllamaBenchmarkAdapter } = await import('./ocr-benchmark-ollama.mjs');
  assert.equal(typeof createOllamaBenchmarkAdapter, 'function');
  let calls = 0;
  const transport = {
    endpoint: 'http://127.0.0.1:11434',
    isolated: true,
    modelDigest: async () => 'c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb',
    countInputTokens: async () => 12,
    chat: async () => { calls += 1; throw new Error('unexpected model call'); },
  };
  const adapter = createOllamaBenchmarkAdapter({ transport });
  await assert.rejects(
    adapter.review({ prompt: 'x'.repeat(60_001), allowedPaths: ['src/example.js'] }),
    /BENCHMARK_PROMPT_BYTE_BUDGET_EXCEEDED/,
  );
  assert.equal(calls, 0);

  assert.throws(() => createOllamaBenchmarkAdapter({
    transport: { ...transport, endpoint: 'http://ollama.example:11434' },
  }), /BENCHMARK_OLLAMA_DESTINATION_INVALID/);
});

test('local Ollama adapter requires exact full-request token counting before any call', async () => {
  const { createOllamaBenchmarkAdapter } = await import('./ocr-benchmark-ollama.mjs');
  let calls = 0;
  let countedRequest;
  const adapter = createOllamaBenchmarkAdapter({
    transport: {
      endpoint: 'http://127.0.0.1:11434',
      isolated: true,
      modelDigest: async () => 'c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb',
      countInputTokens: async request => {
        countedRequest = request;
        return 16_001;
      },
      chat: async () => { calls += 1; },
    },
  });

  await assert.rejects(
    adapter.review({ prompt: 'short prompt', allowedPaths: ['src/example.js'] }),
    /BENCHMARK_INPUT_TOKEN_BUDGET_EXCEEDED/,
  );
  assert.equal(calls, 0);
  assert.equal(countedRequest.messages.length, 2);
  assert.ok(countedRequest.messages[0].content.includes('Review synthetic source changes only.'));
  assert.ok(countedRequest.format);
});

test('local Ollama adapter does not retry transport failures and rejects model digest drift', async () => {
  const { createOllamaBenchmarkAdapter } = await import('./ocr-benchmark-ollama.mjs');
  assert.equal(typeof createOllamaBenchmarkAdapter, 'function');
  let calls = 0;
  const adapter = createOllamaBenchmarkAdapter({
    transport: {
      endpoint: 'http://127.0.0.1:11434',
      isolated: true,
      modelDigest: async () => 'c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb',
      countInputTokens: async () => 12,
      chat: async () => {
        calls += 1;
        throw new Error('transport failure');
      },
    },
  });

  await assert.rejects(
    adapter.review({ prompt: 'bounded prompt', allowedPaths: ['src/example.js'] }),
    /transport failure/,
  );
  assert.equal(calls, 1);

  let identityChecks = 0;
  calls = 0;
  const changedModelAdapter = createOllamaBenchmarkAdapter({
    transport: {
      endpoint: 'http://127.0.0.1:11434',
      isolated: true,
      modelDigest: async () => {
        identityChecks += 1;
        return identityChecks === 1
          ? 'c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb'
          : '0'.repeat(64);
      },
      countInputTokens: async () => 12,
      chat: async () => {
        calls += 1;
        return {
          model: 'gemma4:e4b',
          done: true,
          message: {
            role: 'assistant',
            content: JSON.stringify({
              schema_version: '1.0',
              mode: 'review',
              status: 'success',
              coverage: 1,
              findings: [],
              message: '',
            }),
          },
          prompt_eval_count: 10,
          eval_count: 2,
        };
      },
    },
  });
  await assert.rejects(
    changedModelAdapter.review({ prompt: 'bounded prompt', allowedPaths: ['src/example.js'] }),
    /BENCHMARK_MODEL_IDENTITY_MISMATCH/,
  );
  assert.equal(calls, 1);
  assert.equal(identityChecks, 2);
});
