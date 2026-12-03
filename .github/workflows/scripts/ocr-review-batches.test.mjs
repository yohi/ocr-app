import assert from 'node:assert/strict';
import test from 'node:test';
import * as batchModule from './ocr-review-batches.mjs';
import { extractChangeRecords, parseReviewDiff } from './ocr-diff-files.mjs';

const {
  groupFilesIntoBatches, mergeBatchResults, allFilesCovered, splitDiffByHunks,
} = batchModule;

test('related files stay in one batch and every changed line is preserved', () => {
  const files = ['a.mjs', 'b.mjs', 'c.mjs'];
  const diffByFile = { 'a.mjs': 'x'.repeat(300), 'b.mjs': 'y'.repeat(300), 'c.mjs': 'z'.repeat(300) };
  const relations = [{ from: 'a.mjs', to: 'b.mjs' }];
  const { batches } = groupFilesIntoBatches({ files, diffByFile, relations, limits: { maxDiffChars: 700, maxFilesPerBatch: 2 } });
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0].files.sort(), ['a.mjs', 'b.mjs']);
  assert.equal(batches.reduce((n, b) => n + b.diff.length, 0), 901);
});

test('related-file components do not get split around an unrelated earlier file', () => {
  const files = ['a.mjs', 'b.mjs', 'c.mjs'];
  const diffByFile = Object.fromEntries(files.map(file => [file, `diff:${file}`]));
  const { batches } = groupFilesIntoBatches({
    files,
    diffByFile,
    relations: [{ from: 'b.mjs', to: 'c.mjs' }],
    limits: { maxDiffChars: 100, maxFilesPerBatch: 2 },
  });

  assert.deepEqual(batches.map(batch => batch.files), [['a.mjs'], ['b.mjs', 'c.mjs']]);
});

test('batched file diffs retain boundaries when neither diff has a trailing newline', () => {
  const files = ['a.mjs', 'b.mjs'];
  const diffByFile = {
    'a.mjs': [
      'diff --git a/a.mjs b/a.mjs',
      '--- a/a.mjs',
      '+++ b/a.mjs',
      '@@ -1 +1 @@',
      '-oldA',
      '+newA',
    ].join('\n'),
    'b.mjs': [
      'diff --git a/b.mjs b/b.mjs',
      '--- a/b.mjs',
      '+++ b/b.mjs',
      '@@ -1 +1 @@',
      '-oldB',
      '+newB',
    ].join('\n'),
  };
  const { batches } = groupFilesIntoBatches({ files, diffByFile });

  assert.equal(batches.length, 1);
  assert.deepEqual(parseReviewDiff(batches[0].diff).files, files);
});

test('batches reviewable paths with Unicode and punctuation', () => {
  const files = ['資料/[draft] (v2).mjs'];
  const { batches, uncovered } = groupFilesIntoBatches({
    files, diffByFile: { [files[0]]: 'diff content' },
  });
  assert.deepEqual(batches.map(batch => batch.files), [files]);
  assert.deepEqual(uncovered, []);
  const merged = mergeBatchResults({
    results: [{ ...okBatch(files), diffPresent: true }],
    expectedPaths: files,
  });
  assert.equal(merged.status, 'success');
});

test('oversized file is split by hunks without dropping changed lines', () => {
  const diff = 'diff --git a/big.mjs b/big.mjs\n@@ -1 +1 @@\n+aaa\n@@ -2 +2 @@\n+bbb\n';
  const { batches } = groupFilesIntoBatches({
    files: ['big.mjs'], diffByFile: { 'big.mjs': diff }, relations: [],
    limits: { maxDiffChars: 60, maxFilesPerBatch: 10 },
  });
  assert.ok(batches.length >= 2);
  const joined = batches.map(batch => batch.diff).join('');
  assert.match(joined, /\+aaa/);
  assert.match(joined, /\+bbb/);
});

test('merge fails coverage when a reviewable file is missing from all batches', () => {
  const result = mergeBatchResults({
    results: [{ status: 'success', coverage: 1, findings: [], message: '' }],
    expectedPaths: ['a.mjs', 'b.mjs'],
  });
  assert.equal(result.status, 'failed');
  assert.ok(result.coverage < 1);
});

test('oversized single hunk is split while preserving changed lines and line numbers', () => {
  const diff = [
    'diff --git a/big.mjs b/big.mjs',
    '@@ -10,3 +10,3 @@ function big()',
    '+aaaaaaaaaaaaaaaaaaaa',
    '+bbbbbbbbbbbbbbbbbbbb',
    '+cccccccccccccccccccc',
  ].join('\n');
  const chunks = splitDiffByHunks(diff, 100);
  assert.ok(chunks.length >= 2);
  const joined = chunks.join('\n');
  assert.match(joined, /\+aaaaaaaaaaaaaaaaaaaa/);
  assert.match(joined, /\+bbbbbbbbbbbbbbbbbbbb/);
  assert.match(joined, /\+cccccccccccccccccccc/);
  assert.match(joined, /\+10,1/);
  assert.match(joined, /\+11,1/);
  assert.match(joined, /\+12,1/);
  assert.ok(chunks.every(chunk => chunk.length <= 100));
});

test('unsplittable hunk fails closed', () => {
  const diff = 'diff --git a/big.mjs b/big.mjs\n@@ -1 +1 @@\n+' + 'x'.repeat(200);
  assert.throws(() => splitDiffByHunks(diff, 40), /DIFF_HUNK_UNSPLITTABLE/);
});

const okBatch = (files, extra = {}) => ({
  status: 'success', coverage: 1, findings: [], message: '', schema_version: '1.0', files, diffPresent: true, ...extra,
});

test('partial batch coverage cannot be promoted to a complete review', () => {
  const result = mergeBatchResults({
    results: [okBatch(['a.mjs'], { coverage: 0.4 }), okBatch(['b.mjs'])],
    expectedPaths: ['a.mjs', 'b.mjs'],
  });
  assert.equal(result.status, 'failed');
  assert.ok(result.coverage < 1);
});

test('missing, invalid and non-numeric coverage fail closed', () => {
  for (const extra of [{ coverage: undefined }, { coverage: 1.5 }, { coverage: '1' }]) {
    const result = mergeBatchResults({ results: [okBatch(['a.mjs'], extra)], expectedPaths: ['a.mjs'] });
    assert.equal(result.status, 'failed');
  }
});

test('batch without its diff or with truncation cannot pass', () => {
  const noDiff = mergeBatchResults({ results: [okBatch(['a.mjs'], { diffPresent: false })], expectedPaths: ['a.mjs'] });
  const truncated = mergeBatchResults({ results: [okBatch(['a.mjs'], { message: 'truncated (<truncated 78180 bytes>)' })], expectedPaths: ['a.mjs'] });
  assert.equal(noDiff.status, 'failed');
  assert.equal(truncated.status, 'failed');
});

test('a skipped or failed batch fails the whole review', () => {
  for (const status of ['skipped', 'failed']) {
    const result = mergeBatchResults({ results: [okBatch(['a.mjs'], { status })], expectedPaths: ['a.mjs'] });
    assert.equal(result.status, 'failed');
  }
});

test('reviewable files with zero batches fail closed', () => {
  const result = mergeBatchResults({ results: [], expectedPaths: ['a.mjs'] });
  assert.equal(result.status, 'failed');
});

test('one failed hunk batch for the same file fails the whole review', () => {
  const result = mergeBatchResults({
    results: [okBatch(['a.mjs']), okBatch(['a.mjs'], { status: 'failed', coverage: 0 })],
    expectedPaths: ['a.mjs'],
  });
  assert.equal(result.status, 'failed');
});

test('merge skips when there are no reviewable files', () => {
  assert.equal(mergeBatchResults({ results: [], expectedPaths: [] }).status, 'skipped');
});

test('allFilesCovered requires every expected file in some batch', () => {
  const batches = [{ files: ['a.mjs'], diff: '' }];
  assert.equal(allFilesCovered({ batches, expectedPaths: ['a.mjs'] }), true);
  assert.equal(allFilesCovered({ batches, expectedPaths: ['a.mjs', 'b.mjs'] }), false);
});

test('verifyChangeCoverage exports the P0 record coverage contract', () => {
  assert.equal(typeof batchModule.verifyChangeCoverage, 'function');
});

test('verifyChangeCoverage detects missing, unexpected, and duplicate diff records', {
  skip: typeof batchModule.verifyChangeCoverage !== 'function',
}, () => {
  const snapshots = {
    baseTipSha: 'd'.repeat(40),
    mergeBaseSha: 'b'.repeat(40),
    headSha: 'a'.repeat(40),
  };
  const completeDiff = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1 +1 @@',
    '-before',
    '+after',
  ].join('\n');
  const expectedRecords = extractChangeRecords({ diff: completeDiff, snapshots }).records;
  const complete = batchModule.verifyChangeCoverage({
    expectedRecords,
    batches: [{ diff: completeDiff, recordIds: expectedRecords.map(record => record.id) }],
  });
  assert.deepEqual(complete, {
    complete: true,
    missing: [],
    unexpected: [],
    duplicate: [],
  });

  const wrongFileScope = batchModule.verifyChangeCoverage({
    expectedRecords,
    batches: [{
      files: ['b.js'],
      diff: completeDiff,
      recordIds: expectedRecords.map(record => record.id),
    }],
  });
  assert.equal(wrongFileScope.complete, false);
  assert.equal(wrongFileScope.unexpected.length > 0, true);

  const partial = batchModule.verifyChangeCoverage({
    expectedRecords,
    batches: [{
      diff: completeDiff.split('\n').filter(line => line !== '+after').join('\n'),
      recordIds: [expectedRecords[0].id],
    }],
  });
  assert.equal(partial.complete, false);
  assert.equal(partial.missing.length, 1);

  const duplicate = batchModule.verifyChangeCoverage({
    expectedRecords,
    batches: [
      { diff: completeDiff, recordIds: expectedRecords.map(record => record.id) },
      { diff: completeDiff, recordIds: expectedRecords.map(record => record.id) },
    ],
  });
  assert.equal(duplicate.complete, false);
  assert.equal(duplicate.duplicate.length, expectedRecords.length);

  const unexpected = batchModule.verifyChangeCoverage({
    expectedRecords,
    batches: [{
      diff: `${completeDiff}\n+unexpected-change`,
      recordIds: expectedRecords.map(record => record.id),
    }],
  });
  assert.equal(unexpected.complete, false);
  assert.equal(unexpected.unexpected.length > 0, true);
});
