import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import * as batchModule from './ocr-review-batches.mjs';
import { extractChangeRecords, parseReviewDiff } from './ocr-diff-files.mjs';

const {
  groupFilesIntoBatches, mergeBatchResults, allFilesCovered, splitDiffByHunks,
} = batchModule;
const CHANGE_SNAPSHOTS = {
  baseTipSha: 'd'.repeat(40),
  mergeBaseSha: 'b'.repeat(40),
  headSha: 'a'.repeat(40),
};

function createGitFixture(initialFiles) {
  const root = mkdtempSync(join(tmpdir(), 'ocr-change-coverage-'));
  const cwd = join(root, 'repo');
  const globalConfig = join(root, 'global.gitconfig');
  mkdirSync(cwd);
  writeFileSync(globalConfig, '[diff]\n\trenames = false\n');
  const runGit = (...args) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: globalConfig,
    },
  });
  const git = (...args) => runGit(...args).trimEnd();
  const write = (path, content) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  git('init', '--quiet', '-b', 'main');
  git('config', 'user.name', 'OCR Test');
  git('config', 'user.email', 'ocr-test@example.invalid');
  git('config', 'core.filemode', 'true');
  for (const [path, content] of Object.entries(initialFiles)) write(path, content);
  git('add', '--all');
  git('commit', '--quiet', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  return {
    cwd,
    git,
    base,
    write,
    chmod: (path, mode) => chmodSync(join(cwd, path), mode),
    remove: path => unlinkSync(join(cwd, path)),
    rename: (from, to) => git('mv', from, to),
    commit() {
      git('add', '--all');
      git('commit', '--quiet', '-m', 'change');
    },
    diff(...options) {
      return runGit('diff', '--no-ext-diff', '--no-color', '--find-renames', ...options, base, 'HEAD', '--');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function canonicalRecordPayload(record) {
  return JSON.stringify({
    path: record.path,
    oldPath: record.oldPath,
    newPath: record.newPath,
    side: record.side,
    line: record.line,
    kind: record.kind,
    content: record.content,
  });
}

function sortedStrings(values) {
  return [...values].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

function assertCanonicalCoverage(diff, maxDiffChars, label) {
  const canonical = extractChangeRecords({ diff, snapshots: CHANGE_SNAPSHOTS });
  assert.equal(canonical.complete, true, `${label}: source diff must be complete`);
  const parsed = parseReviewDiff(diff);
  const grouped = groupFilesIntoBatches({
    files: parsed.files,
    diffByFile: Object.fromEntries(parsed.byFile),
    limits: { maxDiffChars, maxFilesPerBatch: 10 },
  });
  assert.deepEqual(grouped.uncovered, [], `${label}: every changed path must be batched`);
  const batches = grouped.batches.map(batch => ({
    ...batch,
    recordIds: extractChangeRecords({
      diff: batch.diff,
      snapshots: CHANGE_SNAPSHOTS,
    }).records.map(record => record.id),
  }));
  const batchedRecords = batches.flatMap(batch =>
    extractChangeRecords({ diff: batch.diff, snapshots: CHANGE_SNAPSHOTS }).records);

  assert.deepEqual(
    sortedStrings(batchedRecords.map(canonicalRecordPayload)),
    sortedStrings(canonical.records.map(canonicalRecordPayload)),
    `${label}: canonical and batched change-record multisets must match`,
  );
  assert.equal(
    batchModule.verifyChangeCoverage({ expectedRecords: canonical.records, batches }).complete,
    true,
    `${label}: canonical change coverage must pass`,
  );
  return { batches, canonical, parsed };
}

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

test('a final diff newline is not interpreted as hunk context', () => {
  const diff = [
    'diff --git a/deleted.js b/deleted.js',
    '--- a/deleted.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-deleted',
    '',
  ].join('\n');
  const chunks = splitDiffByHunks(diff, 200);

  assert.equal(chunks.length, 1);
  assert.match(chunks[0], /@@ -1,1 \+0,0 @@/);
  assert.equal(chunks[0].endsWith('\n'), false);
});

test('later chunks are measured after repeated file metadata is removed', () => {
  const diff = [
    'diff --git a/old.js b/new.js',
    'similarity index 100%',
    'rename from old.js',
    'rename to new.js',
    'old mode 100644',
    'new mode 100755',
    '@@ -1 +1 @@',
    '+x',
    `+${'y'.repeat(20)}`,
  ].join('\n');

  const chunks = splitDiffByHunks(diff, 140);

  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 140));
  assert.match(chunks[0], /rename from old\.js/);
  assert.doesNotMatch(chunks[1], /rename from old\.js|old mode 100644/);
});

test('real Git diffs preserve canonical change records across metadata-bearing batch splits', () => {
  const sourceLines = Array.from({ length: 40 }, (_, index) =>
    `line-${String(index + 1).padStart(2, '0')}-${'x'.repeat(48)}`);
  const renamedLargeLines = Array.from({ length: 30 }, (_, index) =>
    `large-${String(index + 1).padStart(2, '0')}-${'x'.repeat(80)}`);
  const scenarios = [
    {
      name: 'ordinary multiple hunk split',
      initial: { 'src/ordinary.js': `${sourceLines.join('\n')}\n` },
      update(repo) {
        const changed = [...sourceLines];
        changed[1] = `ordinary-new-02-${'y'.repeat(48)}`;
        changed[36] = `ordinary-new-37-${'y'.repeat(48)}`;
        repo.write('src/ordinary.js', `${changed.join('\n')}\n`);
      },
      path: 'src/ordinary.js',
      status: 'modified',
      split: 'per-hunk',
    },
    {
      name: 'rename-only',
      initial: { 'src/old-name.js': 'export const value = 1;\n' },
      update: repo => repo.rename('src/old-name.js', 'src/new-name.js'),
      path: 'src/new-name.js',
      oldPath: 'src/old-name.js',
      newPath: 'src/new-name.js',
      status: 'renamed',
    },
    {
      name: 'rename plus multiple hunks',
      initial: { 'src/old-many.js': `${sourceLines.join('\n')}\n` },
      update(repo) {
        repo.rename('src/old-many.js', 'src/new-many.js');
        const changed = [...sourceLines];
        changed[1] = `renamed-new-02-${'y'.repeat(48)}`;
        changed[36] = `renamed-new-37-${'y'.repeat(48)}`;
        repo.write('src/new-many.js', `${changed.join('\n')}\n`);
      },
      path: 'src/new-many.js',
      oldPath: 'src/old-many.js',
      newPath: 'src/new-many.js',
      status: 'renamed',
      split: 'per-hunk',
    },
    {
      name: 'rename plus one oversized hunk',
      initial: { 'src/old-large.js': `${renamedLargeLines.join('\n')}\n` },
      update(repo) {
        repo.rename('src/old-large.js', 'src/new-large.js');
        const changed = [...renamedLargeLines];
        for (let index = 0; index < 12; index += 1) {
          changed[index] = `changed-${String(index + 1).padStart(2, '0')}-${'y'.repeat(80)}`;
        }
        repo.write('src/new-large.js', `${changed.join('\n')}\n`);
      },
      diffOptions: ['--find-renames=40%'],
      path: 'src/new-large.js',
      oldPath: 'src/old-large.js',
      newPath: 'src/new-large.js',
      status: 'renamed',
      split: 'single-hunk',
    },
    {
      name: 'mode-only change',
      initial: { 'scripts/run.sh': '#!/bin/sh\necho before\n' },
      update: repo => repo.chmod('scripts/run.sh', 0o755),
      path: 'scripts/run.sh',
      oldPath: 'scripts/run.sh',
      newPath: 'scripts/run.sh',
      status: 'mode_changed',
    },
    {
      name: 'mode change plus multiple hunk split',
      initial: { 'scripts/many.sh': `${sourceLines.join('\n')}\n` },
      update(repo) {
        repo.chmod('scripts/many.sh', 0o755);
        const changed = [...sourceLines];
        changed[1] = `mode-new-02-${'y'.repeat(48)}`;
        changed[36] = `mode-new-37-${'y'.repeat(48)}`;
        repo.write('scripts/many.sh', `${changed.join('\n')}\n`);
      },
      path: 'scripts/many.sh',
      oldPath: 'scripts/many.sh',
      newPath: 'scripts/many.sh',
      status: 'mode_changed',
      split: 'per-hunk',
    },
    {
      name: 'copy plus multiple hunks',
      initial: { 'src/source.js': `${sourceLines.join('\n')}\n` },
      update(repo) {
        const changed = [...sourceLines];
        changed[1] = `copy-new-02-${'y'.repeat(48)}`;
        changed[36] = `copy-new-37-${'y'.repeat(48)}`;
        repo.write('src/copied.js', `${changed.join('\n')}\n`);
      },
      diffOptions: ['--find-copies=50%', '--find-copies-harder'],
      path: 'src/copied.js',
      oldPath: 'src/source.js',
      newPath: 'src/copied.js',
      status: 'copied',
      split: 'per-hunk',
    },
    {
      name: 'deleted file split',
      initial: { 'src/deleted.js': `${sourceLines.join('\n')}\n` },
      update: repo => repo.remove('src/deleted.js'),
      path: 'src/deleted.js',
      oldPath: 'src/deleted.js',
      newPath: null,
      status: 'deleted',
      split: 'single-hunk',
    },
  ];

  for (const scenario of scenarios) {
    const repo = createGitFixture(scenario.initial);
    try {
      scenario.update(repo);
      repo.commit();
      const diff = repo.diff(...(scenario.diffOptions ?? []));
      assert.ok(diff.endsWith('\n'), `${scenario.name}: fixture must preserve Git's final LF`);
      const maxDiffChars = scenario.split === 'single-hunk'
        ? Math.floor(diff.length / 2)
        : scenario.split === 'per-hunk' ? diff.length - 1 : diff.length + 1;
      const { batches, canonical, parsed } =
        assertCanonicalCoverage(diff, maxDiffChars, scenario.name);

      assert.equal(parsed.segments[0]?.status, scenario.status, `${scenario.name}: status`);
      assert.equal(parsed.segments[0]?.oldPath ?? null,
        scenario.oldPath === undefined ? scenario.path : scenario.oldPath);
      assert.equal(parsed.segments[0]?.newPath ?? null,
        scenario.newPath === undefined ? scenario.path : scenario.newPath);
      if (scenario.split) assert.ok(batches.length > 1, `${scenario.name}: must split into batches`);
      if (scenario.status === 'renamed') {
        assert.equal(canonical.records.filter(record => record.kind === 'rename').length, 1);
      }
      if (scenario.status === 'copied') {
        assert.equal(canonical.records.filter(record => record.kind === 'copy').length, 1);
      }
      if (scenario.status === 'mode_changed') {
        assert.equal(canonical.records.filter(record => record.kind === 'mode').length, 1);
      }
    } finally {
      repo.cleanup();
    }
  }
});

test('real Git deletion diff fits the exact bound after its final LF is removed', () => {
  const repo = createGitFixture({ 'src/deleted.js': 'removed\n' });
  try {
    repo.remove('src/deleted.js');
    repo.commit();
    const diff = repo.diff();
    assert.ok(diff.endsWith('\n'));
    const maxDiffChars = diff.length - 1;
    assert.equal(diff.slice(0, -1).length, maxDiffChars);

    const { batches, canonical } =
      assertCanonicalCoverage(diff, maxDiffChars, 'deletion final-LF boundary');

    assert.equal(canonical.records[0].kind, 'delete');
    assert.equal(batches.length, 1);
    assert.equal(batches[0].diff.length, maxDiffChars);
  } finally {
    repo.cleanup();
  }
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
