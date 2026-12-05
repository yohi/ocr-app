import assert from 'node:assert/strict';
import test from 'node:test';
import * as diffFiles from './ocr-diff-files.mjs';
const { decodeGitPath, parseReviewDiff, validateDiffCoverage } = diffFiles;

const header = (oldPath, newPath) => `diff --git a/${oldPath} b/${newPath}`;

test('decodes quoted and escaped Git paths', () => {
  assert.equal(decodeGitPath('"a/foo\\tbar.mjs"'), 'a/foo\tbar.mjs');
  assert.equal(decodeGitPath('a/normal.mjs'), 'a/normal.mjs');
  assert.equal(decodeGitPath('"b/日本語 ファイル.tf"'), 'b/日本語 ファイル.tf');
});

test('parses an ordinary diff and keeps file identity', () => {
  const diff = `${header('a.mjs', 'a.mjs')}\n--- a/a.mjs\n+++ b/a.mjs\n@@ -1 +1 @@\n+x\n`;
  const parsed = parseReviewDiff(diff);
  assert.deepEqual(parsed.files, ['a.mjs']);
  assert.match(parsed.byFile.get('a.mjs'), /\+x/);
  assert.equal(validateDiffCoverage({ diff, expectedPaths: ['a.mjs'] }).complete, true);
});

test('hunk content that resembles file headers does not change path identity', () => {
  const diff = [
    header('src/file.js', 'src/file.js'),
    '--- a/src/file.js',
    '+++ b/src/file.js',
    '@@ -1,2 +1,2 @@',
    '--- a/not-a-path.js',
    '+++ b/not-a-path.js',
  ].join('\n');
  const parsed = parseReviewDiff(diff);

  assert.deepEqual(parsed.files, ['src/file.js']);
  assert.equal(parsed.malformed.length, 0);
  assert.equal(parsed.segments[0].oldPath, 'src/file.js');
  assert.equal(parsed.segments[0].newPath, 'src/file.js');
});

test('new and deleted file mode metadata preserves null old and new paths', () => {
  const added = [
    header('added.js', 'added.js'),
    'new file mode 100644',
    '@@ -0,0 +1 @@',
    '+added',
  ].join('\n');
  const deleted = [
    header('deleted.js', 'deleted.js'),
    'deleted file mode 100644',
    '@@ -1 +0,0 @@',
    '-deleted',
  ].join('\n');
  const parsed = parseReviewDiff([added, deleted].join('\n'));

  assert.deepEqual(parsed.segments.map(({ path, oldPath, newPath, status }) => ({
    path, oldPath, newPath, status,
  })), [
    { path: 'added.js', oldPath: null, newPath: 'added.js', status: 'added' },
    { path: 'deleted.js', oldPath: 'deleted.js', newPath: null, status: 'deleted' },
  ]);
});

test('rename and copy records retain mode changes', () => {
  const renamed = [
    'diff --git a/old.sh b/new.sh',
    'old mode 100644',
    'new mode 100755',
    'similarity index 100%',
    'rename from old.sh',
    'rename to new.sh',
  ].join('\n');
  const copied = [
    'diff --git a/source.sh b/copy.sh',
    'old mode 100644',
    'new mode 100755',
    'similarity index 100%',
    'copy from source.sh',
    'copy to copy.sh',
  ].join('\n');
  const { records, complete } = diffFiles.extractChangeRecords({
    diff: [renamed, copied].join('\n'),
    snapshots: {
      baseTipSha: 'b'.repeat(40),
      mergeBaseSha: 'c'.repeat(40),
      headSha: 'd'.repeat(40),
    },
  });

  assert.equal(complete, true);
  assert.deepEqual(records.map(({ path, kind, content }) => ({ path, kind, content })), [
    { path: 'new.sh', kind: 'rename', content: 'old.sh -> new.sh' },
    { path: 'new.sh', kind: 'mode', content: '100644 -> 100755' },
    { path: 'copy.sh', kind: 'copy', content: 'source.sh -> copy.sh' },
    { path: 'copy.sh', kind: 'mode', content: '100644 -> 100755' },
  ]);
});

test('parses spaces, Unicode and quoted paths without losing hunks', () => {
  const diff = [
    'diff --git "a/foo bar.mjs" "b/foo bar.mjs"',
    '--- "a/foo bar.mjs"',
    '+++ "b/foo bar.mjs"',
    '@@ -1 +1 @@',
    '+space',
    'diff --git a/日本語.tf b/日本語.tf',
    '--- a/日本語.tf',
    '+++ b/日本語.tf',
    '@@ -1 +1 @@',
    '+unicode',
  ].join('\n');
  const parsed = parseReviewDiff(diff);
  assert.deepEqual([...parsed.files].sort(), ['foo bar.mjs', '日本語.tf']);
  assert.match(parsed.byFile.get('foo bar.mjs'), /\+space/);
  assert.match(parsed.byFile.get('日本語.tf'), /\+unicode/);
});

test('parses Git headers with unquoted spaces and UTF-8 octal escapes', () => {
  const diff = [
    'diff --git a/foo bar.mjs b/foo bar.mjs',
    '--- a/foo bar.mjs',
    '+++ b/foo bar.mjs',
    '@@ -1 +1 @@',
    '+space',
    'diff --git "a/\\346\\227\\245\\346\\234\\254\\350\\252\\236.tf" "b/\\346\\227\\245\\346\\234\\254\\350\\252\\236.tf"',
    '--- "a/\\346\\227\\245\\346\\234\\254\\350\\252\\236.tf"',
    '+++ "b/\\346\\227\\245\\346\\234\\254\\350\\252\\236.tf"',
    '@@ -1 +1 @@',
    '+unicode',
  ].join('\n');
  const expectedPaths = ['foo bar.mjs', '日本語.tf'];
  const coverage = validateDiffCoverage({ diff, expectedPaths });
  assert.equal(coverage.complete, true);
  assert.deepEqual([...coverage.files].sort(), expectedPaths);
});

test('uses file metadata to disambiguate unquoted paths containing a b/ sequence', () => {
  const path = 'dir b/sub b/file.mjs';
  const diff = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    '+content',
  ].join('\n');

  const parsed = parseReviewDiff(diff);
  assert.deepEqual(parsed.files, [path]);
  assert.equal(parsed.malformed.length, 0);
});

test('marks ambiguous unquoted Git headers malformed when metadata cannot resolve them', () => {
  const diff = [
    'diff --git a/dir b/sub b/file.mjs b/dir b/sub b/file.mjs',
    '@@ -1 +1 @@',
    '+content',
  ].join('\n');

  const parsed = parseReviewDiff(diff);
  assert.deepEqual(parsed.files, []);
  assert.equal(parsed.malformed.length, 1);
});

test('parses added, deleted and renamed files', () => {
  const added = ['diff --git a/new.mjs b/new.mjs', 'new file mode 100644', '--- /dev/null', '+++ b/new.mjs', '@@ -0,0 +1 @@', '+added'].join('\n');
  const deleted = ['diff --git a/old.mjs b/old.mjs', 'deleted file mode 100644', '--- a/old.mjs', '+++ /dev/null', '@@ -1 +0,0 @@', '-deleted'].join('\n');
  const renamed = ['diff --git a/old-name.mjs b/new-name.mjs', 'similarity index 100%', 'rename from old-name.mjs', 'rename to new-name.mjs'].join('\n');
  const parsed = parseReviewDiff([added, deleted, renamed].join('\n'));
  assert.deepEqual([...parsed.files].sort(), ['new-name.mjs', 'new.mjs', 'old.mjs']);
  assert.match(parsed.byFile.get('new.mjs'), /\+added/);
  assert.match(parsed.byFile.get('old.mjs'), /-deleted/);
  assert.ok(parsed.byFile.has('new-name.mjs'));
});

test('uses the new path for a renamed diff when file metadata is absent', () => {
  const diff = [
    'diff --git a/old-name.mjs b/new-name.mjs',
    '@@ -1 +1 @@',
    '+updated',
  ].join('\n');

  assert.deepEqual(parseReviewDiff(diff).files, ['new-name.mjs']);
});

test('missing diff is never replaced by an empty string success', () => {
  const diff = `${header('a.mjs', 'a.mjs')}\n@@ -1 +1 @@\n+x\n`;
  const coverage = validateDiffCoverage({ diff, expectedPaths: ['a.mjs', 'missing.mjs'] });
  assert.equal(coverage.complete, false);
  assert.deepEqual(coverage.missing, ['missing.mjs']);
});

test('segments never mix hunks between files', () => {
  const diff = [
    `${header('a.mjs', 'a.mjs')}`, '@@ -1 +1 @@', '+a',
    `${header('b.mjs', 'b.mjs')}`, '@@ -1 +1 @@', '+b',
  ].join('\n');
  const parsed = parseReviewDiff(diff);
  assert.doesNotMatch(parsed.byFile.get('a.mjs'), /\+b/);
  assert.doesNotMatch(parsed.byFile.get('b.mjs'), /\+a/);
});

test('prototype-like keys cannot poison the diff map', () => {
  const diff = [
    `${header('__proto__.mjs', '__proto__.mjs')}`, '@@ -1 +1 @@', '+x',
    `${header('constructor', 'constructor')}`, '@@ -1 +1 @@', '+y',
  ].join('\n');
  const parsed = parseReviewDiff(diff);
  assert.ok(parsed.byFile instanceof Map);
  assert.equal(Object.getPrototypeOf(parsed.byFile), Map.prototype);
  assert.match(parsed.byFile.get('__proto__.mjs'), /\+x/);
  assert.match(parsed.byFile.get('constructor'), /\+y/);
});

test('parses a NUL-framed change ledger with rename, add, delete, and modified paths', () => {
  const parsed = diffFiles.parseGitNameStatus([
    'M', 'README.md',
    'A', 'docs/new file.md',
    'D', 'old.md',
    'R100', 'before.md', 'after.md',
    '',
  ].join('\0'));

  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.files, [
    { path: 'README.md', oldPath: 'README.md', newPath: 'README.md', status: 'modified' },
    { path: 'docs/new file.md', oldPath: null, newPath: 'docs/new file.md', status: 'added' },
    { path: 'old.md', oldPath: 'old.md', newPath: null, status: 'deleted' },
    { path: 'after.md', oldPath: 'before.md', newPath: 'after.md', status: 'renamed' },
  ]);

  const invalid = diffFiles.parseGitNameStatus('R100\0before.md\0');
  assert.equal(invalid.complete, false, 'an incomplete rename record cannot become a complete ledger');
});

test('readChangedFiles preserves mixed text and excluded-binary numstat records', async () => {
  const snapshots = {
    mergeBaseSha: 'c'.repeat(40),
    headSha: 'd'.repeat(40),
  };
  const runCommand = async (_command, args) => args.includes('--name-status')
    ? ['M', 'README.md', 'M', 'asset.bin', ''].join('\0')
    : ['1\t1\tREADME.md', '-\t-\tasset.bin', ''].join('\0');

  const changedFiles = await diffFiles.readChangedFiles({
    snapshots,
    cwd: '/fixture',
    runCommand,
  });

  assert.deepEqual(changedFiles, [
    {
      path: 'README.md',
      oldPath: 'README.md',
      newPath: 'README.md',
      status: 'modified',
      insertions: 1,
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
  ]);
});

test('readChangedFiles rejects partial-dash numstat counts instead of treating them as binary', async () => {
  const snapshots = {
    mergeBaseSha: 'c'.repeat(40),
    headSha: 'd'.repeat(40),
  };
  for (const numstat of ['-\t0\tasset.bin\0', '0\t-\tasset.bin\0']) {
    const runCommand = async (_command, args) => args.includes('--name-status')
      ? 'M\0asset.bin\0'
      : numstat;
    await assert.rejects(
      diffFiles.readChangedFiles({ snapshots, cwd: '/fixture', runCommand }),
      { message: 'OCR_CHANGE_LEDGER_INVALID' },
    );
  }
});

test('extracts stable records only from changed lines and distinct metadata', () => {
  const snapshots = {
    baseTipSha: 'b'.repeat(40),
    mergeBaseSha: 'c'.repeat(40),
    headSha: 'd'.repeat(40),
  };
  const diff = [
    'diff --git a/src/example.js b/src/example.js',
    'index 1234567..abcdef0 100644',
    '--- a/src/example.js',
    '+++ b/src/example.js',
    '@@ -10,3 +10,4 @@',
    ' context before',
    '-same',
    '+same',
    '+same',
    ' context after',
    'diff --git a/old-name.md b/new-name.md',
    'similarity index 100%',
    'rename from old-name.md',
    'rename to new-name.md',
    'diff --git a/scripts/run.sh b/scripts/run.sh',
    'old mode 100644',
    'new mode 100755',
  ].join('\n');

  const extracted = diffFiles.extractChangeRecords({ diff, snapshots });
  assert.equal(extracted.complete, true);
  assert.equal(extracted.records.length, 5);
  assert.deepEqual(
    extracted.records.map(({ path, side, line, kind, content }) => ({ path, side, line, kind, content })),
    [
      { path: 'src/example.js', side: 'base', line: 11, kind: 'delete', content: 'same' },
      { path: 'src/example.js', side: 'head', line: 11, kind: 'add', content: 'same' },
      { path: 'src/example.js', side: 'head', line: 12, kind: 'add', content: 'same' },
      { path: 'new-name.md', side: 'head', line: null, kind: 'rename', content: 'old-name.md -> new-name.md' },
      { path: 'scripts/run.sh', side: 'head', line: null, kind: 'mode', content: '100644 -> 100755' },
    ],
  );
  assert.equal(new Set(extracted.records.map(record => record.id)).size, 5);
  assert.doesNotMatch(JSON.stringify(extracted.records), /context before|context after/);
  assert.deepEqual(
    diffFiles.extractChangeRecords({ diff, snapshots }).records.map(record => record.id),
    extracted.records.map(record => record.id),
  );
  assert.notEqual(
    diffFiles.extractChangeRecords({
      diff,
      snapshots: { ...snapshots, headSha: 'e'.repeat(40) },
    }).records[0].id,
    extracted.records[0].id,
    'record identity must bind the immutable snapshots',
  );
});

test('extractChangeRecords marks ambiguous diffs and invalid snapshot identities incomplete', () => {
  const snapshots = {
    baseTipSha: 'b'.repeat(40),
    mergeBaseSha: 'c'.repeat(40),
    headSha: 'd'.repeat(40),
  };
  const ambiguous = diffFiles.extractChangeRecords({
    diff: 'diff --git a/dir b/sub b/file b/dir b/sub b/file\n@@ -1 +1 @@\n+x',
    snapshots,
  });
  assert.equal(ambiguous.complete, false);

  const invalidIdentity = diffFiles.extractChangeRecords({ diff: '+x', snapshots: {} });
  assert.equal(invalidIdentity.complete, false);
});
