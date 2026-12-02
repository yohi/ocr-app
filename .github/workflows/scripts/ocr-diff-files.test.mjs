import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeGitPath, parseReviewDiff, validateDiffCoverage,
} from './ocr-diff-files.mjs';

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
