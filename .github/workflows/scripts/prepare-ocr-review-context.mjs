import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { extractChangeRecords } from './ocr-diff-files.mjs';

const execFile = promisify(nodeExecFile);
const DEFAULT_MAX_DIFF_CHARS = 500_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/i;
// Only reduce surrounding context; every changed line must remain present.
const DIFF_CONTEXT_LEVELS = ['80', '20', '3', '0'];

function isSafeReviewPath(filePath) {
  return typeof filePath === 'string' && filePath.length > 0 &&
    !filePath.includes('\0') && !filePath.startsWith('/') && !filePath.startsWith('\\') &&
    !filePath.split(/[\\/]+/).includes('..');
}

function isSafeBaseRef(baseRef) {
  return typeof baseRef === 'string' && /^[A-Za-z0-9._/-]+$/.test(baseRef) &&
    !baseRef.startsWith('/') && !baseRef.endsWith('/') &&
    !baseRef.includes('..') && !baseRef.includes('//');
}

function isCommitSha(commitSha) {
  return typeof commitSha === 'string' && /^[0-9a-f]{40}$/i.test(commitSha);
}

function normalizeReviewableFiles(preview) {
  if (!preview || !Array.isArray(preview.reviewable_files)) {
    throw new Error('OCR preview has no reviewable file list');
  }

  return preview.reviewable_files.map(file => {
    const path = file?.path;
    if (!isSafeReviewPath(path)) throw new Error(`Unsafe review path: ${String(path)}`);
    return {
      path,
      status: typeof file.status === 'string' ? file.status : 'modified',
    };
  });
}

function normalizeExcludedFiles(preview) {
  if (!Array.isArray(preview?.excluded_files)) return [];

  return preview.excluded_files.map(file => {
    const path = file?.path;
    if (!isSafeReviewPath(path)) throw new Error(`Unsafe excluded path: ${String(path)}`);
    return {
      path,
      status: typeof file.status === 'string' ? file.status : 'modified',
      exclude_reason: typeof file.exclude_reason === 'string' ? file.exclude_reason : 'unspecified',
    };
  });
}

async function executeCommand(command, args, { cwd }) {
  const { stdout } = await execFile(command, args, {
    cwd,
    maxBuffer: DEFAULT_MAX_DIFF_CHARS * 4,
  });
  return stdout;
}

function parseRules(rawRules) {
  let rules;
  try {
    rules = JSON.parse(rawRules);
  } catch (error) {
    throw new Error(`OCR rule output is not valid JSON: ${error.message}`);
  }
  if (!rules || typeof rules !== 'object' || !Array.isArray(rules.groups)) {
    throw new Error('OCR rule output has no groups');
  }
  return rules;
}

function normalizeVerifiedSelection(selection) {
  if (
    !selection ||
    selection.complete !== true ||
    !Array.isArray(selection.reviewableFiles) ||
    !Array.isArray(selection.excludedFiles)
  ) {
    throw new Error('OCR_SELECTION_NOT_VERIFIED');
  }
  const seen = new Set();
  const reviewableFiles = selection.reviewableFiles.map(file => {
    const path = file?.path;
    if (!isSafeReviewPath(path) || typeof file.status !== 'string' || file.status.length === 0 || seen.has(path)) {
      throw new Error('OCR_SELECTION_INVALID');
    }
    seen.add(path);
    return { path, status: file.status };
  });
  const excludedFiles = selection.excludedFiles.map(file => {
    const path = file?.path;
    if (
      !isSafeReviewPath(path) ||
      typeof file.status !== 'string' ||
      file.status.length === 0 ||
      typeof file.exclude_reason !== 'string' ||
      file.exclude_reason.length === 0 ||
      seen.has(path)
    ) {
      throw new Error('OCR_SELECTION_INVALID');
    }
    seen.add(path);
    return { path, status: file.status, exclude_reason: file.exclude_reason };
  });
  return { reviewableFiles, excludedFiles };
}

function normalizeSnapshots(snapshots, commitSha) {
  if (
    !snapshots ||
    !SHA_PATTERN.test(snapshots.baseTipSha ?? '') ||
    !SHA_PATTERN.test(snapshots.mergeBaseSha ?? '') ||
    !SHA_PATTERN.test(snapshots.headSha ?? '') ||
    !isCommitSha(commitSha) ||
    snapshots.headSha.toLowerCase() !== commitSha.toLowerCase()
  ) {
    throw new Error('OCR_SNAPSHOT_IDENTITY_INVALID');
  }
  return {
    baseTipSha: snapshots.baseTipSha.toLowerCase(),
    mergeBaseSha: snapshots.mergeBaseSha.toLowerCase(),
    headSha: snapshots.headSha.toLowerCase(),
  };
}

export async function resolveReviewSnapshots({
  baseRef,
  commitSha,
  cwd,
  runCommand = executeCommand,
} = {}) {
  if (!isSafeBaseRef(baseRef) || !isCommitSha(commitSha) || typeof cwd !== 'string' || cwd.length === 0) {
    throw new Error('Review snapshot inputs are invalid');
  }

  const runGit = async args => {
    try {
      const output = await runCommand('git', args, { cwd });
      return typeof output === 'string' ? output.trim() : '';
    } catch {
      throw new Error('Review snapshot resolution failed');
    }
  };

  const baseOutput = await runGit([
    'rev-parse', '--verify', '--end-of-options', `refs/remotes/origin/${baseRef}^{commit}`,
  ]);
  if (!SHA_PATTERN.test(baseOutput)) throw new Error('Review base tip resolution failed');
  const headOutput = await runGit(['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']);
  if (!SHA_PATTERN.test(headOutput) || headOutput.toLowerCase() !== commitSha.toLowerCase()) {
    throw new Error('Review head does not match the payload SHA');
  }
  const mergeBaseOutput = await runGit([
    'merge-base', '--all', baseOutput.toLowerCase(), commitSha.toLowerCase(),
  ]);
  const mergeBases = mergeBaseOutput.split(/\r?\n/).filter(Boolean);
  if (mergeBases.length !== 1 || !SHA_PATTERN.test(mergeBases[0])) {
    throw new Error('Review merge base is missing or ambiguous');
  }

  return Object.freeze({
    baseTipSha: baseOutput.toLowerCase(),
    mergeBaseSha: mergeBases[0].toLowerCase(),
    headSha: headOutput.toLowerCase(),
  });
}

export async function buildReviewContext({
  selection,
  snapshots: rawSnapshots,
  changedFiles = [],
  ruleDigest,
  baseRef,
  commitSha,
  rulePath,
  cwd,
  runCommand = executeCommand,
  maxDiffChars = DEFAULT_MAX_DIFF_CHARS,
}) {
  const snapshots = normalizeSnapshots(rawSnapshots, commitSha);
  const { reviewableFiles, excludedFiles } = normalizeVerifiedSelection(selection);
  if (!isSafeBaseRef(baseRef)) throw new Error('Base ref is invalid');
  if (typeof ruleDigest !== 'string' || !DIGEST_PATTERN.test(ruleDigest)) {
    throw new Error('OCR rule digest is invalid');
  }
  if (!Array.isArray(changedFiles)) throw new Error('OCR change ledger is invalid');
  if (typeof rulePath !== 'string' || rulePath.length === 0) throw new Error('Rule path is required');
  if (!Number.isInteger(maxDiffChars) || maxDiffChars <= 0) throw new Error('Maximum diff size is invalid');

  if (reviewableFiles.length === 0) {
    return {
      base_ref: baseRef,
      commit_sha: commitSha,
      reviewable_files: [],
      excluded_files: excludedFiles,
      rules: { schema_version: '1', groups: [] },
      diff: '',
    };
  }

  const paths = reviewableFiles.map(file => file.path);
  const selectedPaths = new Set(paths);
  const diffPaths = [...new Set(changedFiles
    .filter(file => selectedPaths.has(file?.path))
    .flatMap(file => [file.oldPath, file.newPath])
    .filter(path => typeof path === 'string' && path.length > 0))];
  const pathspecs = diffPaths.length > 0 ? diffPaths : paths;
  const ruleOutput = await runCommand('ocr', [
    'delegate',
    'rule',
    '--format',
    'json',
    '--rule',
    rulePath,
    ...paths,
  ], { cwd });
  let diff = null;
  for (const contextLines of DIFF_CONTEXT_LEVELS) {
    let candidate;
    try {
      candidate = await runCommand('git', [
        // Do not let pathspec magic expand the selected reviewable files.
        '--literal-pathspecs',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--find-renames',
        `--unified=${contextLines}`,
        snapshots.mergeBaseSha,
        snapshots.headSha,
        '--',
        ...pathspecs,
      ], { cwd });
    } catch (error) {
      // A bounded stdout buffer may overflow with high surrounding context.
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') continue;
      throw error;
    }
    if (typeof candidate !== 'string') throw new Error('Git diff output is invalid');
    if (candidate.length === 0) throw new Error('Review diff is empty for reviewable files');
    if (candidate.length <= maxDiffChars) {
      diff = candidate;
      break;
    }
  }
  // Never truncate changed lines or misrepresent partial review coverage.
  if (diff === null) throw new Error('Review diff is too large');

  return {
    base_ref: baseRef,
    commit_sha: commitSha,
    reviewable_files: reviewableFiles,
    excluded_files: excludedFiles,
    rules: parseRules(ruleOutput),
    diff,
  };
}

function verifyRecordCoverage({ records, changedFiles, reviewableFiles }) {
  const expectedPaths = new Set(reviewableFiles.map(file => file.path));
  const expectedFiles = changedFiles.filter(file => expectedPaths.has(file.path));
  if (expectedFiles.length !== expectedPaths.size) return false;

  for (const file of expectedFiles) {
    const fileRecords = records.filter(record => record.path === file.path);
    const additions = fileRecords.filter(record => record.kind === 'add').length;
    const deletions = fileRecords.filter(record => record.kind === 'delete').length;
    const metadata = fileRecords.some(record =>
      ['copy', 'file', 'mode', 'rename', 'binary'].includes(record.kind));
    if (
      additions !== file.insertions ||
      deletions !== file.deletions ||
      (additions === 0 && deletions === 0 && !metadata) ||
      fileRecords.length === 0
    ) {
      return false;
    }
  }
  return records.every(record => expectedPaths.has(record.path));
}

export async function buildInternalReviewContext(options = {}) {
  const { selection, snapshots: rawSnapshots, changedFiles = [], ruleDigest } = options;
  const snapshots = normalizeSnapshots(rawSnapshots, options.commitSha);
  const normalizedSelection = normalizeVerifiedSelection(selection);
  if (!Array.isArray(changedFiles)) throw new Error('OCR change ledger is invalid');
  const legacyContext = await buildReviewContext(options);
  const reviewablePaths = normalizedSelection.reviewableFiles.map(file => file.path);
  let records = [];

  if (reviewablePaths.length > 0) {
    const selectedPaths = new Set(reviewablePaths);
    const diffPaths = [...new Set(changedFiles
      .filter(file => selectedPaths.has(file?.path))
      .flatMap(file => [file.oldPath, file.newPath])
      .filter(path => typeof path === 'string' && path.length > 0))];
    const canonicalDiff = await (options.runCommand ?? executeCommand)('git', [
      '--literal-pathspecs',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--find-renames',
      '--unified=0',
      snapshots.mergeBaseSha,
      snapshots.headSha,
      '--',
      ...(diffPaths.length > 0 ? diffPaths : reviewablePaths),
    ], { cwd: options.cwd });
    if (typeof canonicalDiff !== 'string' || canonicalDiff.length === 0) {
      throw new Error('OCR_CHANGE_RECORDS_INCOMPLETE');
    }
    const extracted = extractChangeRecords({ diff: canonicalDiff, snapshots });
    if (!extracted.complete || !verifyRecordCoverage({
      records: extracted.records,
      changedFiles,
      reviewableFiles: normalizedSelection.reviewableFiles,
    })) {
      throw new Error('OCR_CHANGE_RECORDS_INCOMPLETE');
    }
    records = extracted.records;
  }

  const excludedFiles = normalizedSelection.excludedFiles.map(file => {
    if (file.status !== 'renamed') return file;
    const changed = changedFiles.find(candidate => candidate?.path === file.path);
    if (
      changed?.status !== 'renamed' ||
      changed.newPath !== file.path ||
      changed.oldPath === file.path ||
      !isSafeReviewPath(changed.oldPath)
    ) {
      throw new Error('OCR_CHANGE_RECORDS_INCOMPLETE');
    }
    return { ...file, oldPath: changed.oldPath };
  });

  return Object.freeze({
    internalContext: Object.freeze({
      snapshots,
      verifiedSelection: Object.freeze({
        ...normalizedSelection,
        excludedFiles,
        complete: true,
        ruleDigest,
      }),
      ruleDigest,
      rules: legacyContext.rules,
      records: Object.freeze(records),
      diff: legacyContext.diff,
      fallbackDiff: legacyContext.diff,
    }),
    legacyContext,
  });
}

export async function main({ env = process.env } = {}) {
  const outputPath = env.OCR_CONTEXT_PATH;
  const internalOutputPath = env.OCR_INTERNAL_CONTEXT_PATH;
  if (!env.OCR_SNAPSHOTS_PATH || !env.OCR_SELECTION_PATH || !outputPath || !internalOutputPath) {
    throw new Error('OCR snapshot, selection, and context paths are required');
  }
  const snapshots = JSON.parse(fs.readFileSync(env.OCR_SNAPSHOTS_PATH, 'utf8'));
  const selection = JSON.parse(fs.readFileSync(env.OCR_SELECTION_PATH, 'utf8'));
  const rulePath = env.OCR_RULE_PATH;
  const ruleBytes = fs.readFileSync(resolve(process.cwd(), rulePath));
  const actualRuleDigest = createHash('sha256').update(ruleBytes).digest('hex');
  if (
    typeof env.OCR_RULE_SHA256 !== 'string' ||
    env.OCR_RULE_SHA256 !== actualRuleDigest ||
    snapshots.ruleDigest !== actualRuleDigest
  ) {
    throw new Error('OCR trusted rule digest mismatch');
  }
  const changedFiles = selection.changedFiles;
  const { internalContext, legacyContext } = await buildInternalReviewContext({
    selection,
    snapshots,
    changedFiles,
    ruleDigest: actualRuleDigest,
    baseRef: env.BASE_REF,
    commitSha: env.COMMIT_SHA,
    rulePath,
    cwd: process.cwd(),
  });
  fs.writeFileSync(outputPath, JSON.stringify(legacyContext));
  fs.writeFileSync(internalOutputPath, JSON.stringify(internalContext));
  console.log(`Prepared OCR review context for ${legacyContext.reviewable_files.length} file(s); diff_chars=${legacyContext.diff.length}`);
  return internalContext;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
