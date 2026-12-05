import assert from 'node:assert/strict';
import { execFile as nodeExecFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  buildReviewContext,
  resolveReviewSnapshots,
} from './prepare-ocr-review-context.mjs';
import { readChangedFiles } from './ocr-diff-files.mjs';
import { validateReviewResult } from './validate-ocr-result.mjs';
import {
  validateBoundPreview,
  validateOpenCodeReviewPreview,
  validateOpenCodeReviewRules,
} from './opencodereview-contract.mjs';

const execFile = promisify(nodeExecFile);
const EXPECTED_REVIEWABLE_PATHS = ['README.md'];
const EXPECTED_EXCLUDED_PATHS = ['notes.md'];
const INITIAL_README = '# OpenCodeReview contract fixture\n\nOriginal text.\n';
const UPDATED_README = `${INITIAL_README}\nChanged content for the contract check.\n`;
const EXCLUDED_MARKDOWN = '# Outside the configured include patterns\n\nExcluded fixture.\n';
const BASE_ONLY_FILE = 'This change is on B but not on H.\n';

export function getExecutablePaths(env = process.env) {
  return {
    git: '/usr/bin/git',
    ocr: join(env.HOME, '.local/bin/ocr'),
  };
}

function runGit(args, cwd, gitExecutable) {
  return execFileSync(gitExecutable, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function parseCliJson(output, errorCode) {
  try {
    return JSON.parse(output);
  } catch {
    throw new Error(errorCode);
  }
}

export async function createFixture(root, gitExecutable) {
  const repoPath = join(root, 'target-repo');
  const remotePath = join(root, 'origin.git');
  await mkdir(repoPath);
  runGit(['init', '--quiet', '--bare', remotePath], root, gitExecutable);
  runGit(['init', '--quiet', '--initial-branch=main', repoPath], root, gitExecutable);
  runGit(['config', 'user.name', 'OpenCodeReview Contract Check'], repoPath, gitExecutable);
  runGit(['config', 'user.email', 'opencodereview-contract@localhost'], repoPath, gitExecutable);

  await writeFile(join(repoPath, 'README.md'), INITIAL_README);
  runGit(['add', 'README.md'], repoPath, gitExecutable);
  runGit(['commit', '--quiet', '-m', 'contract fixture base'], repoPath, gitExecutable);
  runGit(['remote', 'add', 'origin', remotePath], repoPath, gitExecutable);
  runGit(['push', '--quiet', '--set-upstream', 'origin', 'main'], repoPath, gitExecutable);
  const mergeBaseSha = runGit(['rev-parse', 'HEAD'], repoPath, gitExecutable);

  runGit(['checkout', '--quiet', '-b', 'review-head'], repoPath, gitExecutable);
  await writeFile(join(repoPath, 'README.md'), UPDATED_README);
  await writeFile(join(repoPath, 'notes.md'), EXCLUDED_MARKDOWN);
  runGit(['add', 'README.md', 'notes.md'], repoPath, gitExecutable);
  runGit(['commit', '--quiet', '-m', 'contract fixture change'], repoPath, gitExecutable);
  const headSha = runGit(['rev-parse', 'HEAD'], repoPath, gitExecutable);

  runGit(['checkout', '--quiet', 'main'], repoPath, gitExecutable);
  await writeFile(join(repoPath, 'base-only.txt'), BASE_ONLY_FILE);
  runGit(['add', 'base-only.txt'], repoPath, gitExecutable);
  runGit(['commit', '--quiet', '-m', 'advance base after the review fork'], repoPath, gitExecutable);
  runGit(['push', '--quiet', 'origin', 'main'], repoPath, gitExecutable);
  runGit(['fetch', '--quiet', 'origin', 'main'], repoPath, gitExecutable);
  runGit(['checkout', '--quiet', 'review-head'], repoPath, gitExecutable);

  const baseTipSha = runGit(['rev-parse', 'refs/remotes/origin/main'], repoPath, gitExecutable);
  const mergeBases = runGit(['merge-base', '--all', baseTipSha, headSha], repoPath, gitExecutable)
    .split(/\r?\n/).filter(Boolean);
  assert.equal(mergeBases.length, 1, 'the synthetic history must have exactly one merge base');
  assert.equal(mergeBases[0], mergeBaseSha);
  return { repoPath, baseTipSha, mergeBaseSha, headSha, commitSha: headSha };
}

export async function checkOpenCodeReviewContract({
  env = process.env,
  runCommand = execFile,
} = {}) {
  const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
  const rulePath = resolve(scriptsDirectory, '../config/markdown-review-rules.json');
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'opencodereview-contract-'));
  const executables = getExecutablePaths(env);

  try {
    const fixture = await createFixture(temporaryDirectory, executables.git);
    const { repoPath, baseTipSha, mergeBaseSha, headSha } = fixture;
    const cliEnv = { ...env, OCR_NO_UPDATE: '1' };
    const snapshots = await resolveReviewSnapshots({
      baseRef: 'main',
      commitSha: headSha,
      cwd: repoPath,
    });
    assert.deepEqual(snapshots, { baseTipSha, mergeBaseSha, headSha });

    const previewArgs = [
      'delegate',
      'preview',
      '--format',
      'json',
      '--rule',
      rulePath,
      '--from',
      baseTipSha,
      '--to',
      headSha,
    ];
    const previewOutput = execFileSync(executables.ocr, previewArgs, {
      cwd: repoPath,
      encoding: 'utf8',
      env: cliEnv,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const preview = validateOpenCodeReviewPreview(
      parseCliJson(previewOutput, 'OCR_PREVIEW_JSON_INVALID'),
    );
    assert.equal(preview.from.toLowerCase(), baseTipSha.toLowerCase(),
      'fixed SHA preview must report B as from');
    assert.equal(preview.to.toLowerCase(), headSha.toLowerCase(),
      'fixed SHA preview must report H as to');
    assert.equal(preview.merge_base.toLowerCase(), mergeBaseSha.toLowerCase(),
      'fixed SHA preview must report the unique M');

    const legacyPreviewOutput = execFileSync(executables.ocr, [
      'delegate', 'preview', '--format', 'json', '--rule', rulePath,
      '--from', 'origin/main', '--to', headSha,
    ], {
      cwd: repoPath,
      encoding: 'utf8',
      env: cliEnv,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const legacyPreview = validateOpenCodeReviewPreview(
      parseCliJson(legacyPreviewOutput, 'OCR_LEGACY_PREVIEW_JSON_INVALID'),
    );
    const selectionShape = value => ({
      reviewable: value.reviewable_files.map(({ path, status, insertions, deletions }) =>
        ({ path, status, insertions, deletions })),
      excluded: value.excluded_files.map(({ path, status, insertions, deletions, exclude_reason }) =>
        ({ path, status, insertions, deletions, exclude_reason })),
    });
    assert.deepEqual(selectionShape(preview), selectionShape(legacyPreview),
      'fixed SHA selection must preserve the previous ref-based selection');

    assert.deepEqual(
      preview.reviewable_files.map(file => file.path).sort(),
      EXPECTED_REVIEWABLE_PATHS,
      'OpenCodeReview must select only the configured reviewable fixture',
    );
    assert.deepEqual(
      preview.excluded_files.map(file => file.path).sort(),
      EXPECTED_EXCLUDED_PATHS,
      'OpenCodeReview must report the out-of-scope fixture as excluded',
    );

    const ruleDigest = createHash('sha256').update(readFileSync(rulePath)).digest('hex');
    const changedFiles = await readChangedFiles({ snapshots, cwd: repoPath });
    const selection = validateBoundPreview({
      preview,
      snapshots,
      changedFiles,
      ruleDigest,
    });
    assert.equal(selection.complete, true, `bound preview must be complete: ${selection.issues.join(',')}`);

    const context = await buildReviewContext({
      selection,
      snapshots,
      changedFiles,
      ruleDigest,
      baseRef: 'main',
      commitSha: headSha,
      rulePath,
      cwd: repoPath,
      runCommand: (command, args, { cwd }) => runCommand(command, args, {
        cwd,
        encoding: 'utf8',
        env: cliEnv,
        maxBuffer: 10 * 1024 * 1024,
      }).then(({ stdout }) => stdout),
    });
    validateOpenCodeReviewRules(context.rules);

    assert.deepEqual(
      context.rules.groups.flatMap(group => group.files).sort(),
      EXPECTED_REVIEWABLE_PATHS,
      'OpenCodeReview rules must cover the selected fixture',
    );
    assert.ok(context.diff.includes('Changed content for the contract check.'));

    validateReviewResult({
      expectedReviewableFiles: EXPECTED_REVIEWABLE_PATHS.length,
      expectedReviewablePaths: EXPECTED_REVIEWABLE_PATHS,
      result: { status: 'success', coverage: 1, findings: [] },
    });

    return {
      reviewableFiles: preview.reviewable_files.length,
      excludedFiles: preview.excluded_files.length,
      ruleGroups: context.rules.groups.length,
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await checkOpenCodeReviewContract();
    console.log(`OPENCODEREVIEW_CONTRACT_OK ${JSON.stringify(result)}`);
  } catch (error) {
    console.error(error?.message ?? 'OPENCODEREVIEW_CONTRACT_FAILED');
    process.exitCode = 1;
  }
}
