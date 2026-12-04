import assert from 'node:assert/strict';
import test from 'node:test';

const contract = await import('./opencodereview-contract.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});

const previewFixture = () => ({
  schema_version: '1',
  mode: 'range',
  repository: 'fixture-repo',
  from: 'origin/main',
  to: 'a'.repeat(40),
  merge_base: 'b'.repeat(40),
  total_files: 2,
  reviewable_count: 1,
  excluded_count: 1,
  total_insertions: 5,
  total_deletions: 0,
  reviewable_files: [
    { path: 'README.md', status: 'modified', insertions: 2, deletions: 0 },
  ],
  excluded_files: [
    { path: 'notes.md', status: 'added', insertions: 3, deletions: 0, exclude_reason: 'unsupported_ext' },
  ],
});

const rulesFixture = () => ({
  schema_version: '1',
  groups: [
    {
      group_id: 1,
      source: 'custom',
      pattern: 'README.md',
      files: ['README.md'],
      rule: 'Review actionable defects only.',
    },
  ],
});

test('accepts the supported preview contract and allows additive metadata', () => {
  assert.equal(typeof contract.validateOpenCodeReviewPreview, 'function',
    'preview contract validator must be available');
  const preview = previewFixture();
  preview.future_metadata = { source: 'newer CLI' };
  assert.doesNotThrow(() => contract.validateOpenCodeReviewPreview(preview));
});

test('rejects preview counts that disagree with the file arrays', () => {
  assert.equal(typeof contract.validateOpenCodeReviewPreview, 'function',
    'preview contract validator must be available');
  const preview = previewFixture();
  preview.reviewable_count = 2;
  assert.throws(
    () => contract.validateOpenCodeReviewPreview(preview),
    { message: 'OCR_PREVIEW_COUNT_MISMATCH' },
  );
});

test('rejects malformed reviewable and excluded file records', () => {
  assert.equal(typeof contract.validateOpenCodeReviewPreview, 'function',
    'preview contract validator must be available');
  const unsafeReviewable = previewFixture();
  unsafeReviewable.reviewable_files[0].insertions = -1;
  assert.throws(
    () => contract.validateOpenCodeReviewPreview(unsafeReviewable),
    { message: 'OCR_PREVIEW_SCHEMA_INVALID' },
  );

  const missingExcludeReason = previewFixture();
  delete missingExcludeReason.excluded_files[0].exclude_reason;
  assert.throws(
    () => contract.validateOpenCodeReviewPreview(missingExcludeReason),
    { message: 'OCR_PREVIEW_SCHEMA_INVALID' },
  );
});

test('accepts the supported rule contract and rejects malformed groups', () => {
  assert.equal(typeof contract.validateOpenCodeReviewRules, 'function',
    'rule contract validator must be available');
  assert.doesNotThrow(() => contract.validateOpenCodeReviewRules(rulesFixture()));

  const malformed = rulesFixture();
  malformed.groups[0].files = 'README.md';
  assert.throws(
    () => contract.validateOpenCodeReviewRules(malformed),
    { message: 'OCR_RULE_SCHEMA_INVALID' },
  );
});

test('validates preview identity and exact changed-file coverage against immutable snapshots', () => {
  assert.equal(typeof contract.validateBoundPreview, 'function',
    'the bound preview validator must be available');
  const snapshots = {
    baseTipSha: 'b'.repeat(40),
    mergeBaseSha: 'c'.repeat(40),
    headSha: 'd'.repeat(40),
  };
  const changedFiles = [
    { path: 'README.md', oldPath: 'README.md', newPath: 'README.md', status: 'modified', insertions: 2, deletions: 1 },
    { path: 'deleted.md', oldPath: 'deleted.md', newPath: null, status: 'deleted', insertions: 0, deletions: 1 },
    { path: 'renamed.md', oldPath: 'old-name.md', newPath: 'renamed.md', status: 'renamed', insertions: 1, deletions: 0 },
    { path: 'notes.txt', oldPath: null, newPath: 'notes.txt', status: 'added', insertions: 0, deletions: 0 },
  ];
  const preview = {
    schema_version: '1',
    mode: 'range',
    repository: 'fixture-repo',
    from: snapshots.baseTipSha,
    to: snapshots.headSha,
    merge_base: snapshots.mergeBaseSha,
    total_files: 4,
    reviewable_count: 3,
    excluded_count: 1,
    total_insertions: 3,
    total_deletions: 2,
    reviewable_files: [
      { path: 'README.md', status: 'modified', insertions: 2, deletions: 1 },
      { path: 'deleted.md', status: 'deleted', insertions: 0, deletions: 1 },
      { path: 'renamed.md', status: 'renamed', insertions: 1, deletions: 0 },
    ],
    excluded_files: [
      { path: 'notes.txt', status: 'added', insertions: 0, deletions: 0, exclude_reason: 'unsupported_ext' },
    ],
  };

  const result = contract.validateBoundPreview({
    preview,
    snapshots,
    changedFiles,
    ruleDigest: 'e'.repeat(64),
  });
  assert.equal(result.complete, true);
  assert.deepEqual(result.reviewableFiles.map(file => file.path), ['README.md', 'deleted.md', 'renamed.md']);
  assert.deepEqual(result.excludedFiles, [
    { path: 'notes.txt', status: 'added', exclude_reason: 'unsupported_ext' },
  ]);
});

test('bound preview accepts only binary files explicitly excluded by preview', () => {
  const snapshots = {
    baseTipSha: 'b'.repeat(40),
    mergeBaseSha: 'c'.repeat(40),
    headSha: 'd'.repeat(40),
  };
  const changedFiles = [
    {
      path: 'README.md',
      oldPath: 'README.md',
      newPath: 'README.md',
      status: 'modified',
      insertions: 2,
      deletions: 1,
    },
    {
      path: 'asset.bin',
      oldPath: 'asset.bin',
      newPath: 'asset.bin',
      status: 'modified',
      insertions: 0,
      deletions: 0,
      binary: true,
    },
  ];
  const binaryExcluded = {
    schema_version: '1',
    mode: 'range',
    repository: 'fixture-repo',
    from: snapshots.baseTipSha,
    to: snapshots.headSha,
    merge_base: snapshots.mergeBaseSha,
    total_files: 2,
    reviewable_count: 1,
    excluded_count: 1,
    total_insertions: 2,
    total_deletions: 1,
    reviewable_files: [
      { path: 'README.md', status: 'modified', insertions: 2, deletions: 1 },
    ],
    excluded_files: [
      { path: 'asset.bin', status: 'binary', insertions: 0, deletions: 0, exclude_reason: 'binary' },
    ],
  };
  const validate = (preview = binaryExcluded, files = changedFiles) =>
    contract.validateBoundPreview({
      preview,
      snapshots,
      changedFiles: files,
      ruleDigest: 'e'.repeat(64),
    });

  const accepted = validate();
  assert.equal(accepted.complete, true);
  assert.deepEqual(accepted.excludedFiles, [
    { path: 'asset.bin', status: 'binary', exclude_reason: 'binary' },
  ]);

  const binaryMarkedReviewable = {
    ...binaryExcluded,
    reviewable_count: 2,
    excluded_count: 0,
    reviewable_files: [
      ...binaryExcluded.reviewable_files,
      { ...binaryExcluded.excluded_files[0] },
    ],
    excluded_files: [],
  };
  const rejectedReviewableBinary = validate(binaryMarkedReviewable);
  assert.equal(rejectedReviewableBinary.complete, false, 'binary input cannot be reviewable');
  assert.deepEqual(
    rejectedReviewableBinary.reviewableFiles.map(file => file.path),
    ['README.md'],
    'rejected binary inputs are not returned as reviewable',
  );
  assert.equal(validate({
    ...binaryExcluded,
    excluded_files: [{ ...binaryExcluded.excluded_files[0], status: 'modified' }],
  }).complete, false, 'binary status must match the preview contract');
  assert.equal(validate({
    ...binaryExcluded,
    excluded_files: [{ ...binaryExcluded.excluded_files[0], exclude_reason: 'unsupported_ext' }],
  }).complete, false, 'binary exclusion reason must match the preview contract');

  const nonzeroBinaryLedger = changedFiles.map(file => file.path === 'asset.bin'
    ? { ...file, insertions: 1 }
    : file);
  assert.equal(validate(binaryExcluded, nonzeroBinaryLedger).complete, false,
    'binary records cannot claim text line counts');

  const missingBinaryMarker = changedFiles.map(({ binary: _binary, ...file }) => file);
  assert.equal(validate(binaryExcluded, missingBinaryMarker).complete, false,
    'a binary preview record must bind to a binary ledger record');
});

test('bound preview fails closed for moved identity, count anomalies, duplicates, and uncovered ledger entries', () => {
  assert.equal(typeof contract.validateBoundPreview, 'function',
    'the bound preview validator must be available');
  const snapshots = {
    baseTipSha: 'b'.repeat(40),
    mergeBaseSha: 'c'.repeat(40),
    headSha: 'd'.repeat(40),
  };
  const changedFiles = [
    { path: 'README.md', oldPath: 'README.md', newPath: 'README.md', status: 'modified', insertions: 1, deletions: 0 },
    { path: 'notes.txt', oldPath: null, newPath: 'notes.txt', status: 'added', insertions: 0, deletions: 0 },
  ];
  const validPreview = {
    schema_version: '1',
    mode: 'range',
    repository: 'fixture-repo',
    from: snapshots.baseTipSha,
    to: snapshots.headSha,
    merge_base: snapshots.mergeBaseSha,
    total_files: 2,
    reviewable_count: 1,
    excluded_count: 1,
    total_insertions: 1,
    total_deletions: 0,
    reviewable_files: [
      { path: 'README.md', status: 'modified', insertions: 1, deletions: 0 },
    ],
    excluded_files: [
      { path: 'notes.txt', status: 'added', insertions: 0, deletions: 0, exclude_reason: 'unsupported_ext' },
    ],
  };
  const validate = (preview, files = changedFiles) => contract.validateBoundPreview({
    preview, snapshots, changedFiles: files, ruleDigest: 'e'.repeat(64),
  });

  for (const field of ['from', 'to', 'merge_base']) {
    assert.equal(validate({ ...validPreview, [field]: 'f'.repeat(40) }).complete, false, `${field} mismatch`);
  }
  assert.equal(validate({ ...validPreview, total_files: 3 }).complete, false, 'inconsistent counts');
  assert.equal(validate({
    ...validPreview,
    reviewable_files: [...validPreview.reviewable_files, validPreview.reviewable_files[0]],
    reviewable_count: 2,
    total_files: 3,
  }).complete, false, 'duplicate preview targets');
  assert.equal(validate(validPreview, changedFiles.slice(0, 1)).complete, false, 'missing exclusion ledger entry');
  assert.equal(validate({
    ...validPreview,
    excluded_files: [...validPreview.excluded_files, {
      ...validPreview.reviewable_files[0], exclude_reason: 'unexpected',
    }],
    excluded_count: 2,
    total_files: 3,
  }).complete, false, 'reviewable and excluded sets cannot intersect');
});

test('only a valid empty preview is a complete empty selection', () => {
  assert.equal(typeof contract.validateBoundPreview, 'function',
    'the bound preview validator must be available');
  const snapshots = {
    baseTipSha: 'b'.repeat(40),
    mergeBaseSha: 'c'.repeat(40),
    headSha: 'd'.repeat(40),
  };
  const emptyPreview = {
    schema_version: '1',
    mode: 'range',
    repository: 'fixture-repo',
    from: snapshots.baseTipSha,
    to: snapshots.headSha,
    merge_base: snapshots.mergeBaseSha,
    total_files: 0,
    reviewable_count: 0,
    excluded_count: 0,
    total_insertions: 0,
    total_deletions: 0,
    reviewable_files: [],
    excluded_files: [],
  };
  const result = contract.validateBoundPreview({
    preview: emptyPreview,
    snapshots,
    changedFiles: [],
    ruleDigest: 'e'.repeat(64),
  });
  assert.equal(result.complete, true);
  assert.deepEqual(result.reviewableFiles, []);
  assert.equal(contract.validateBoundPreview({
    preview: null, snapshots, changedFiles: [], ruleDigest: 'e'.repeat(64),
  }).complete, false, 'preview failure must not collapse to an empty selection');
});
