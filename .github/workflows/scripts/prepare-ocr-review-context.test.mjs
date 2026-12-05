import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';

import * as reviewContext from './prepare-ocr-review-context.mjs';
const { buildInternalReviewContext, buildReviewContext } = reviewContext;

const commitSha = 'a'.repeat(40);
const execFile = promisify(nodeExecFile);
const snapshots = {
  baseTipSha: 'b'.repeat(40),
  mergeBaseSha: 'c'.repeat(40),
  headSha: commitSha,
};
const ruleDigest = 'e'.repeat(64);
const boundContext = (reviewableFiles = [], excludedFiles = []) => ({
  snapshots,
  ruleDigest,
  selection: { complete: true, reviewableFiles, excludedFiles, issues: [] },
});

test('buildInternalReviewContext binds an excluded rename source to the verified selection', async () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -0,0 +1 @@',
    '+changed',
  ].join('\n');
  const result = await buildInternalReviewContext({
    ...boundContext(
      [{ path: 'src/a.js', status: 'modified' }],
      [{
        path: 'docs/new-private.md',
        status: 'renamed',
        exclude_reason: 'policy',
      }],
    ),
    changedFiles: [
      {
        path: 'src/a.js', oldPath: 'src/a.js', newPath: 'src/a.js',
        status: 'modified', insertions: 1, deletions: 0,
      },
      {
        path: 'docs/new-private.md',
        oldPath: 'docs/old-private.md',
        newPath: 'docs/new-private.md',
        status: 'renamed',
        insertions: 0,
        deletions: 0,
      },
    ],
    baseRef: 'main',
    commitSha,
    rulePath: '.github/workflows/config/markdown-review-rules.json',
    cwd: 'target-repo',
    runCommand: async command => command === 'ocr'
      ? JSON.stringify({ schema_version: '1', groups: [] })
      : diff,
  });

  assert.deepEqual(result.internalContext.verifiedSelection.excludedFiles, [{
    path: 'docs/new-private.md',
    oldPath: 'docs/old-private.md',
    status: 'renamed',
    exclude_reason: 'policy',
  }]);
});

test('buildInternalReviewContext preserves a rename when Git diff.renames is disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-context-rename-detection-test-'));
  const oldPath = 'src/before.js';
  const newPath = 'src/after.js';
  const runGit = async (...args) => {
    const { stdout } = await execFile('git', args, { cwd: root, encoding: 'utf8' });
    return stdout.trim();
  };

  try {
    await runGit('init', '--quiet');
    await runGit('config', 'user.name', 'OCR Rename Test');
    await runGit('config', 'user.email', 'ocr-rename-test@localhost');
    await mkdir(join(root, 'src'), { recursive: true });
    const before = `${Array.from({ length: 20 }, (_, index) =>
      `const value${index} = '${index}';`).join('\n')}\n`;
    const after = before.replace("const value10 = '10';", "const value10 = 'changed';");
    await writeFile(join(root, oldPath), before);
    await runGit('add', oldPath);
    await runGit('commit', '--quiet', '-m', 'base');
    const mergeBaseSha = await runGit('rev-parse', 'HEAD');

    await rename(join(root, oldPath), join(root, newPath));
    await writeFile(join(root, newPath), after);
    await runGit('add', '--all');
    await runGit('commit', '--quiet', '-m', 'rename and edit');
    const headSha = await runGit('rev-parse', 'HEAD');
    await runGit('config', 'diff.renames', 'false');
    const configDisabledDiff = await runGit(
      'diff', '--name-status', mergeBaseSha, headSha, '--', oldPath, newPath,
    );
    assert.deepEqual(configDisabledDiff.split('\n').map(line => line[0]).sort(), ['A', 'D']);

    const result = await buildInternalReviewContext({
      snapshots: { baseTipSha: mergeBaseSha, mergeBaseSha, headSha },
      selection: {
        complete: true,
        reviewableFiles: [{ path: newPath, status: 'renamed' }],
        excludedFiles: [],
      },
      changedFiles: [{
        path: newPath,
        oldPath,
        newPath,
        status: 'renamed',
        insertions: 1,
        deletions: 1,
      }],
      ruleDigest,
      baseRef: 'main',
      commitSha: headSha,
      rulePath: 'rules.json',
      cwd: root,
      runCommand: async (command, args, options) => {
        if (command === 'ocr') return '{"schema_version":"1","groups":[]}';
        const { stdout } = await execFile(command, args, {
          cwd: options.cwd,
          encoding: 'utf8',
        });
        return stdout;
      },
    });

    assert.ok(result.internalContext.records.some(record =>
      record.kind === 'rename' && record.oldPath === oldPath && record.newPath === newPath));
    assert.deepEqual(
      result.internalContext.records.filter(record => record.kind === 'add').length,
      1,
    );
    assert.deepEqual(
      result.internalContext.records.filter(record => record.kind === 'delete').length,
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildReviewContext prepares rules and diff for the selected files', async () => {
  const calls = [];
  const context = await buildReviewContext({
    ...boundContext(
      [
        { path: 'README.md', status: 'modified' },
        { path: 'docs/example.md', status: 'added' },
      ],
      [
        { path: '_mk/system.mk', status: 'modified', exclude_reason: 'unsupported_ext' },
      ],
    ),
    baseRef: 'master',
    commitSha,
    rulePath: '../self-repo/.github/workflows/config/markdown-review-rules.json',
    cwd: 'target-repo',
    runCommand: async (command, args, options) => {
      calls.push({ command, args, options });
      if (command === 'ocr') {
        return JSON.stringify({ schema_version: '1', groups: [{ group_id: 1, rule: 'review' }] });
      }
      return [
        'diff --git a/README.md b/README.md\n+changed',
        'diff --git a/docs/example.md b/docs/example.md\n+docs change',
      ].join('\n');
    },
  });

  assert.deepEqual(context, {
    base_ref: 'master',
    commit_sha: commitSha,
    reviewable_files: [
      { path: 'README.md', status: 'modified' },
      { path: 'docs/example.md', status: 'added' },
    ],
    excluded_files: [
      { path: '_mk/system.mk', status: 'modified', exclude_reason: 'unsupported_ext' },
    ],
    rules: { schema_version: '1', groups: [{ group_id: 1, rule: 'review' }] },
    diff: [
      'diff --git a/README.md b/README.md\n+changed',
      'diff --git a/docs/example.md b/docs/example.md\n+docs change',
    ].join('\n'),
  });
  assert.deepEqual(calls, [
    {
      command: 'ocr',
      args: [
        'delegate',
        'rule',
        '--format',
        'json',
        '--rule',
        '../self-repo/.github/workflows/config/markdown-review-rules.json',
        'README.md',
        'docs/example.md',
      ],
      options: { cwd: 'target-repo' },
    },
    {
      command: 'git',
      args: [
        '--literal-pathspecs',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--find-renames',
        '--unified=80',
        snapshots.mergeBaseSha,
        snapshots.headSha,
        '--',
        'README.md',
        'docs/example.md',
      ],
      options: { cwd: 'target-repo' },
    },
  ]);
});

test('buildReviewContext does not invoke tools when no files are reviewable', async () => {
  let calls = 0;
  const context = await buildReviewContext({
    ...boundContext(),
    baseRef: 'master',
    commitSha,
    rulePath: '../rules.json',
    cwd: 'target-repo',
    runCommand: async () => {
      calls++;
      return '';
    },
  });

  assert.equal(calls, 0);
  assert.deepEqual(context, {
    base_ref: 'master',
    commit_sha: commitSha,
    reviewable_files: [],
    excluded_files: [],
    rules: { schema_version: '1', groups: [] },
    diff: '',
  });
});

test('buildReviewContext rejects unsafe review paths before invoking Git', async () => {
  await assert.rejects(
    () => buildReviewContext({
      ...boundContext([{ path: '../secret.txt', status: 'modified' }]),
      baseRef: 'master',
      commitSha,
      rulePath: '../rules.json',
      cwd: 'target-repo',
      runCommand: async () => {
        throw new Error('must not run');
      },
    }),
    /OCR_SELECTION_INVALID/,
  );
});

test('buildReviewContext rejects an oversized diff instead of truncating review input', async () => {
  await assert.rejects(
    () => buildReviewContext({
      ...boundContext([{ path: 'README.md', status: 'modified' }]),
      baseRef: 'master',
      commitSha,
      rulePath: '../rules.json',
      cwd: 'target-repo',
      maxDiffChars: 4,
      runCommand: async (command) => command === 'ocr' ? '{"schema_version":"1","groups":[]}' : '12345',
    }),
    /diff is too large/i,
  );
});

test('oversized high-context diff retries with less context without dropping changed lines', async () => {
  const levels = [];
  const context = await buildReviewContext({
    ...boundContext([{ path: 'src/reviewed.ts', status: 'modified' }]),
    baseRef: 'master', commitSha, rulePath: '../rules.json', cwd: 'target-repo',
    maxDiffChars: 20,
    runCommand: async (command, args) => {
      if (command === 'ocr') return '{"schema_version":"1","groups":[]}';
      const level = args.find(arg => arg.startsWith('--unified='));
      levels.push(level);
      return level === '--unified=80' ? 'x'.repeat(21) : 'complete diff';
    },
  });
  assert.deepEqual(levels, ['--unified=80', '--unified=20']);
  assert.equal(context.diff, 'complete diff');
  assert.equal(context.reviewable_files.length, 1);
});

test('oversized diff remains a hard failure even with zero context', async () => {
  const levels = [];
  await assert.rejects(() => buildReviewContext({
    ...boundContext([{ path: 'src/reviewed.ts', status: 'modified' }]),
    baseRef: 'master', commitSha, rulePath: '../rules.json', cwd: 'target-repo',
    maxDiffChars: 4,
    runCommand: async (command, args) => {
      if (command === 'ocr') return '{"schema_version":"1","groups":[]}';
      levels.push(args.find(arg => arg.startsWith('--unified=')));
      return '12345';
    },
  }), /Review diff is too large/);
  assert.deepEqual(levels, ['--unified=80', '--unified=20', '--unified=3', '--unified=0']);
});

test('git stdout buffer overflow retries but unrelated git errors fail closed', async () => {
  const input = { ...boundContext([{ path: 'README.md', status: 'modified' }]),
    baseRef: 'master', commitSha, rulePath: '../rules.json', cwd: 'target-repo' };
  let attempts = 0;
  const context = await buildReviewContext({ ...input,
    runCommand: async command => {
      if (command === 'ocr') return '{"schema_version":"1","groups":[]}';
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('stdout maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      return 'complete diff';
    },
  });
  assert.equal(context.diff, 'complete diff');
  assert.equal(attempts, 2);
  attempts = 0;
  await assert.rejects(() => buildReviewContext({ ...input,
    runCommand: async command => {
      if (command === 'ocr') return '{"schema_version":"1","groups":[]}';
      attempts++;
      throw Object.assign(new Error('git failed'), { code: 'EACCES' });
    },
  }), /git failed/);
  assert.equal(attempts, 1);
});

test('pathspec magic is passed literally and cannot expand the review scope', async () => {
  const gitCommands = [];
  await buildReviewContext({
    ...boundContext([{ path: ':(glob)**', status: 'modified' }]),
    baseRef: 'master', commitSha, rulePath: '../rules.json', cwd: 'target-repo',
    runCommand: async (command, args) => {
      if (command === 'ocr') return '{"schema_version":"1","groups":[]}';
      gitCommands.push(args);
      return 'diff --git a/:(glob)** b/:(glob)**';
    },
  });
  assert.equal(gitCommands.length, 1);
  assert.equal(gitCommands[0][0], '--literal-pathspecs');
  assert.deepEqual(gitCommands[0].slice(-2), ['--', ':(glob)**']);
});

test('empty diff with reviewable files is rejected', async () => {
  await assert.rejects(() => buildReviewContext({
    ...boundContext([{ path: 'README.md', status: 'modified' }]),
    baseRef: 'master', commitSha, rulePath: '../rules.json', cwd: 'target-repo',
    runCommand: async command => command === 'ocr' ? '{"schema_version":"1","groups":[]}' : '',
  }), /Review diff is empty/);
});

test('CLI context preparation uses the workflow step working directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocr-context-test-'));
  const targetDirectory = join(root, 'target-repo');
  const workspaceDirectory = join(root, 'github-workspace');
  const binDirectory = join(root, 'bin');
  const cwdLogPath = join(root, 'cwd.log');
  const snapshotsPath = join(root, 'snapshots.json');
  const selectionPath = join(root, 'selection.json');
  const contextPath = join(root, 'context.json');
  const internalContextPath = join(root, 'internal-context.json');
  const scriptPath = new URL('./prepare-ocr-review-context.mjs', import.meta.url);
  const rawRules = '{"schema_version":"1","groups":[]}';
  const testRuleDigest = (await import('node:crypto')).createHash('sha256').update(rawRules).digest('hex');

  try {
    await Promise.all([
      mkdir(targetDirectory),
      mkdir(workspaceDirectory),
      mkdir(binDirectory),
    ]);
    await writeFile(join(binDirectory, 'ocr'), '#!/bin/sh\nprintf \'%s\\n\' "$PWD" >> "$OCR_TEST_CWD_LOG"\nprintf \'%s\' \'{"schema_version":"1","groups":[]}\'\n');
    await writeFile(join(binDirectory, 'git'), '#!/bin/sh\nprintf \'%s\\n\' "$PWD" >> "$OCR_TEST_CWD_LOG"\nprintf \'%b\' \'diff --git a/README.md b/README.md\\n--- a/README.md\\n+++ b/README.md\\n@@ -0,0 +1 @@\\n+changed\'\n');
    await chmod(join(binDirectory, 'ocr'), 0o755);
    await chmod(join(binDirectory, 'git'), 0o755);
    await writeFile(join(targetDirectory, 'rules.json'), rawRules);
    await writeFile(snapshotsPath, JSON.stringify({ ...snapshots, ruleDigest: testRuleDigest }));
    await writeFile(selectionPath, JSON.stringify({
      complete: true,
      reviewableFiles: [{ path: 'README.md', status: 'modified' }],
      excludedFiles: [],
      changedFiles: [{
        path: 'README.md', oldPath: 'README.md', newPath: 'README.md',
        status: 'modified', insertions: 1, deletions: 0,
      }],
    }));

    await execFile(process.execPath, [scriptPath.pathname], {
      cwd: targetDirectory,
      env: {
        ...process.env,
        BASE_REF: 'master',
        COMMIT_SHA: commitSha,
        OCR_RULE_PATH: 'rules.json',
        OCR_SNAPSHOTS_PATH: snapshotsPath,
        OCR_SELECTION_PATH: selectionPath,
        OCR_CONTEXT_PATH: contextPath,
        OCR_INTERNAL_CONTEXT_PATH: internalContextPath,
        OCR_RULE_SHA256: testRuleDigest,
        OCR_RULE_PATH: 'rules.json',
        GITHUB_WORKSPACE: workspaceDirectory,
        OCR_TEST_CWD_LOG: cwdLogPath,
        PATH: `${binDirectory}:${process.env.PATH ?? ''}`,
      },
    });

    assert.deepEqual(
      (await readFile(cwdLogPath, 'utf8')).trim().split('\n'),
      [targetDirectory, targetDirectory, targetDirectory],
    );
    const internalContext = JSON.parse(await readFile(internalContextPath, 'utf8'));
    assert.equal(internalContext.snapshots.mergeBaseSha, snapshots.mergeBaseSha);
    assert.equal(internalContext.ruleDigest, testRuleDigest);
    assert.equal(internalContext.records.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveReviewSnapshots binds a single base tip, unique merge base, and checked-out head', async () => {
  const baseTipSha = 'b'.repeat(40);
  const mergeBaseSha = 'c'.repeat(40);
  const headSha = commitSha;
  const movedBaseTipSha = 'd'.repeat(40);
  const calls = [];
  let baseRefReads = 0;

  const snapshots = await reviewContext.resolveReviewSnapshots({
    baseRef: 'main',
    commitSha: headSha,
    cwd: 'target-repo',
    runCommand: async (command, args, options) => {
      calls.push({ command, args, options });
      if (args.at(-1) === 'refs/remotes/origin/main^{commit}') {
        baseRefReads += 1;
        return baseRefReads === 1 ? baseTipSha : movedBaseTipSha;
      }
      if (args.at(-1) === 'HEAD^{commit}') return headSha;
      if (args[0] === 'merge-base') return mergeBaseSha;
      throw new Error(`unexpected git invocation: ${args.join(' ')}`);
    },
  });

  assert.deepEqual(snapshots, { baseTipSha, mergeBaseSha, headSha });
  assert.equal(baseRefReads, 1, 'a moving base ref must be resolved only once');
  assert.deepEqual(calls.map(call => call.args[0]), ['rev-parse', 'rev-parse', 'merge-base']);
  assert.deepEqual(calls[2].args.slice(-2), [baseTipSha, headSha]);
  assert.ok(calls.every(call => call.options.cwd === 'target-repo'));
});

test('resolveReviewSnapshots reads actual Git output and keeps a base tip ahead of the merge base', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-snapshot-test-'));
  const repoPath = join(root, 'repo');
  const runGit = (args, options = {}) => execFile('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    ...options,
  });
  try {
    await mkdir(repoPath);
    await runGit(['init', '--quiet', '--initial-branch=main']);
    await runGit(['config', 'user.name', 'Review Snapshot Test']);
    await runGit(['config', 'user.email', 'review-snapshot@localhost']);
    await writeFile(join(repoPath, 'shared.txt'), 'base\n');
    await runGit(['add', 'shared.txt']);
    await runGit(['commit', '--quiet', '-m', 'merge base']);
    const mergeBaseSha = (await runGit(['rev-parse', 'HEAD'])).stdout.trim();

    await runGit(['checkout', '--quiet', '-b', 'review-head']);
    await writeFile(join(repoPath, 'review.txt'), 'head change\n');
    await runGit(['add', 'review.txt']);
    await runGit(['commit', '--quiet', '-m', 'review head']);
    const headSha = (await runGit(['rev-parse', 'HEAD'])).stdout.trim();

    await runGit(['checkout', '--quiet', 'main']);
    await writeFile(join(repoPath, 'base-only.txt'), 'base advanced\n');
    await runGit(['add', 'base-only.txt']);
    await runGit(['commit', '--quiet', '-m', 'advance base']);
    const baseTipSha = (await runGit(['rev-parse', 'HEAD'])).stdout.trim();
    await runGit(['update-ref', 'refs/remotes/origin/main', baseTipSha]);
    await runGit(['checkout', '--quiet', 'review-head']);

    assert.notEqual(baseTipSha, mergeBaseSha);
    assert.deepEqual(await reviewContext.resolveReviewSnapshots({
      baseRef: 'main',
      commitSha: headSha,
      cwd: repoPath,
    }), { baseTipSha, mergeBaseSha, headSha });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveReviewSnapshots rejects missing or ambiguous merge bases and a mismatched checkout', async () => {
  const baseTipSha = 'b'.repeat(40);
  const otherMergeBaseSha = 'e'.repeat(40);
  const headSha = commitSha;
  const baseOptions = {
    baseRef: 'main',
    commitSha: headSha,
    cwd: 'target-repo',
    runCommand: async (_command, args) => {
      if (args.at(-1) === 'refs/remotes/origin/main^{commit}') return baseTipSha;
      if (args.at(-1) === 'HEAD^{commit}') return headSha;
      return '';
    },
  };

  await assert.rejects(
    () => reviewContext.resolveReviewSnapshots(baseOptions),
    /merge base/i,
    'a missing merge base must not be guessed',
  );
  await assert.rejects(
    () => reviewContext.resolveReviewSnapshots({
      ...baseOptions,
      runCommand: async (_command, args) => {
        if (args.at(-1) === 'refs/remotes/origin/main^{commit}') return baseTipSha;
        if (args.at(-1) === 'HEAD^{commit}') return headSha;
        return `${'c'.repeat(40)}\n${otherMergeBaseSha}`;
      },
    }),
    /merge base/i,
    'multiple merge bases must fail closed',
  );
  await assert.rejects(
    () => reviewContext.resolveReviewSnapshots({
      ...baseOptions,
      runCommand: async (_command, args) => {
        if (args.at(-1) === 'refs/remotes/origin/main^{commit}') return baseTipSha;
        if (args.at(-1) === 'HEAD^{commit}') return otherMergeBaseSha;
        return 'c'.repeat(40);
      },
    }),
    /head/i,
    'the payload SHA must match the checked-out head',
  );
});
