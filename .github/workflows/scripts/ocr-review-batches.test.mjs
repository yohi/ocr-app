import assert from 'node:assert/strict';
import test from 'node:test';
import {
  groupFilesIntoBatches, mergeBatchResults, allFilesCovered,
} from './ocr-review-batches.mjs';

test('related files stay in one batch and every changed line is preserved', () => {
  const files = ['a.mjs', 'b.mjs', 'c.mjs'];
  const diffByFile = { 'a.mjs': 'x'.repeat(300), 'b.mjs': 'y'.repeat(300), 'c.mjs': 'z'.repeat(300) };
  const relations = [{ from: 'a.mjs', to: 'b.mjs' }];
  const { batches } = groupFilesIntoBatches({ files, diffByFile, relations, limits: { maxDiffChars: 700, maxFilesPerBatch: 2 } });
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0].files.sort(), ['a.mjs', 'b.mjs']);
  assert.equal(batches.reduce((n, b) => n + b.diff.length, 0), 900);
});

test('oversized file is split by hunks without dropping changed lines', () => {
  const diff = 'diff --git a/big.mjs b/big.mjs\n@@ -1 +1 @@\n+aaa\n@@ -2 +2 @@\n+bbb\n';
  const { batches } = groupFilesIntoBatches({
    files: ['big.mjs'], diffByFile: { 'big.mjs': diff }, relations: [],
    limits: { maxDiffChars: 50, maxFilesPerBatch: 10 },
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

test('merge skips when there are no reviewable files', () => {
  assert.equal(mergeBatchResults({ results: [], expectedPaths: [] }).status, 'skipped');
});

test('allFilesCovered requires every expected file in some batch', () => {
  const batches = [{ files: ['a.mjs'], diff: '' }];
  assert.equal(allFilesCovered({ batches, expectedPaths: ['a.mjs'] }), true);
  assert.equal(allFilesCovered({ batches, expectedPaths: ['a.mjs', 'b.mjs'] }), false);
});
