function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validFileRecord(file, { excluded = false } = {}) {
  return isRecord(file) &&
    isNonEmptyString(file.path) &&
    isNonEmptyString(file.status) &&
    isCount(file.insertions) &&
    isCount(file.deletions) &&
    (!excluded || isNonEmptyString(file.exclude_reason));
}

const SNAPSHOT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const RULE_DIGEST_PATTERN = /^[0-9a-f]{64}$/i;
const CHANGE_STATUSES = new Set(['added', 'deleted', 'modified', 'renamed', 'copied', 'type_changed']);
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;

function isSafeRelativePath(value) {
  return isNonEmptyString(value) &&
    !value.includes('\0') &&
    !value.startsWith('/') &&
    !value.startsWith('\\') &&
    !value.split(/[\\/]+/).includes('..');
}

function isSuperpowersPlanOrSpecMarkdown(filePath) {
  return /^docs\/superpowers\/(?:plans|specs)\/[^/]+\.md$/.test(filePath);
}

export function isMixedScopeSuperpowersMarkdown(filePath, changedFiles) {
  return isSuperpowersPlanOrSpecMarkdown(filePath) &&
    Array.isArray(changedFiles) &&
    changedFiles.some(file => !isSuperpowersPlanOrSpecMarkdown(file.path));
}

function isValidSnapshotSet(snapshots) {
  return isRecord(snapshots) &&
    ['baseTipSha', 'mergeBaseSha', 'headSha'].every(key =>
      typeof snapshots[key] === 'string' && SNAPSHOT_SHA_PATTERN.test(snapshots[key]));
}

export function validateOpenCodeReviewPreview(preview) {
  if (
    !isRecord(preview) ||
    preview.schema_version !== '1' ||
    preview.mode !== 'range' ||
    !isNonEmptyString(preview.repository) ||
    !isNonEmptyString(preview.from) ||
    !isNonEmptyString(preview.to) ||
    !isNonEmptyString(preview.merge_base) ||
    !isCount(preview.total_files) ||
    !isCount(preview.reviewable_count) ||
    !isCount(preview.excluded_count) ||
    !isCount(preview.total_insertions) ||
    !isCount(preview.total_deletions) ||
    !Array.isArray(preview.reviewable_files) ||
    !Array.isArray(preview.excluded_files) ||
    !preview.reviewable_files.every(file => validFileRecord(file)) ||
    !preview.excluded_files.every(file => validFileRecord(file, { excluded: true }))
  ) {
    throw new Error('OCR_PREVIEW_SCHEMA_INVALID');
  }

  if (
    preview.total_files !== preview.reviewable_count + preview.excluded_count ||
    preview.reviewable_count !== preview.reviewable_files.length ||
    preview.excluded_count !== preview.excluded_files.length
  ) {
    throw new Error('OCR_PREVIEW_COUNT_MISMATCH');
  }

  const files = [...preview.reviewable_files, ...preview.excluded_files];
  if (
    preview.total_insertions !== files.reduce((total, file) => total + file.insertions, 0) ||
    preview.total_deletions !== files.reduce((total, file) => total + file.deletions, 0)
  ) {
    throw new Error('OCR_PREVIEW_COUNT_MISMATCH');
  }

  return preview;
}

export function validateBoundPreview({ preview, snapshots, changedFiles, ruleDigest } = {}) {
  const issues = new Set();
  const reviewableFiles = [];
  const excludedFiles = [];

  if (!isValidSnapshotSet(snapshots)) issues.add('SNAPSHOT_IDENTITY_INVALID');
  if (typeof ruleDigest !== 'string' || !RULE_DIGEST_PATTERN.test(ruleDigest)) {
    issues.add('RULE_DIGEST_INVALID');
  }

  let validatedPreview;
  try {
    validatedPreview = validateOpenCodeReviewPreview(preview);
  } catch {
    issues.add('PREVIEW_INVALID');
  }

  if (validatedPreview && isValidSnapshotSet(snapshots)) {
    if (
      validatedPreview.from.toLowerCase() !== snapshots.baseTipSha.toLowerCase() ||
      validatedPreview.to.toLowerCase() !== snapshots.headSha.toLowerCase() ||
      validatedPreview.merge_base.toLowerCase() !== snapshots.mergeBaseSha.toLowerCase()
    ) {
      issues.add('PREVIEW_IDENTITY_MISMATCH');
    }
  }

  if (!Array.isArray(changedFiles)) {
    issues.add('CHANGE_LEDGER_INVALID');
  } else {
    const changedByPath = new Map();
    for (const file of changedFiles) {
      if (
        !isRecord(file) ||
        !isSafeRelativePath(file.path) ||
        !CHANGE_STATUSES.has(file.status) ||
        !isCount(file.insertions) ||
        !isCount(file.deletions) ||
        (file.binary !== undefined && typeof file.binary !== 'boolean') ||
        (file.binary === true && (file.insertions !== 0 || file.deletions !== 0)) ||
        (file.oldPath !== null && !isSafeRelativePath(file.oldPath)) ||
        (file.newPath !== null && !isSafeRelativePath(file.newPath))
      ) {
        issues.add('CHANGE_LEDGER_INVALID');
        continue;
      }
      const pathBindingValid = file.status === 'added'
        ? file.oldPath === null && file.newPath === file.path
        : file.status === 'deleted'
          ? file.oldPath === file.path && file.newPath === null
          : file.status === 'renamed' || file.status === 'copied'
            ? isSafeRelativePath(file.oldPath) && file.newPath === file.path
            : file.oldPath === file.path && file.newPath === file.path;
      if (!pathBindingValid || changedByPath.has(file.path)) {
        issues.add('CHANGE_LEDGER_INVALID');
        continue;
      }
      changedByPath.set(file.path, file);
    }

    if (validatedPreview) {
      if (
        validatedPreview.total_files !== changedFiles.length ||
        validatedPreview.total_insertions !== changedFiles.reduce((total, file) =>
          total + (isCount(file?.insertions) ? file.insertions : 0), 0) ||
        validatedPreview.total_deletions !== changedFiles.reduce((total, file) =>
          total + (isCount(file?.deletions) ? file.deletions : 0), 0)
      ) {
        issues.add('PREVIEW_COUNT_MISMATCH');
      }

      const seenPaths = new Set();
      const previewFiles = [
        ...validatedPreview.reviewable_files.map(file => ({ ...file, excluded: false })),
        ...validatedPreview.excluded_files.map(file => ({ ...file, excluded: true })),
      ];
      for (const file of previewFiles) {
        if (seenPaths.has(file.path)) {
          issues.add('PREVIEW_DUPLICATE_PATH');
          continue;
        }
        seenPaths.add(file.path);
        const changed = changedByPath.get(file.path);
        const statusMatches = changed?.binary === true
          ? file.excluded &&
            file.status === 'binary' &&
            file.exclude_reason === 'binary'
          : changed?.status === file.status;
        if (changed?.binary === true && !file.excluded) {
          issues.add('BINARY_FILE_REVIEWABLE');
        }
        if (
          !changed ||
          !statusMatches ||
          changed.insertions !== file.insertions ||
          changed.deletions !== file.deletions
        ) {
          issues.add('PREVIEW_FILE_SET_MISMATCH');
        }
        if (file.excluded) {
          excludedFiles.push({
            path: file.path,
            status: file.status,
            exclude_reason: file.exclude_reason,
          });
        } else if (changed?.binary !== true) {
          reviewableFiles.push({ path: file.path, status: file.status });
        }
      }
      if (seenPaths.size !== changedByPath.size) issues.add('PREVIEW_FILE_SET_MISMATCH');
    }
  }

  if (issues.size === 0 && changedFiles.some(file => !isSuperpowersPlanOrSpecMarkdown(file.path))) {
    const mixedScopeDocuments = reviewableFiles.filter(file => isSuperpowersPlanOrSpecMarkdown(file.path));
    for (const file of mixedScopeDocuments) {
      excludedFiles.push({
        ...file,
        exclude_reason: 'mixed_change_scope',
      });
    }
    for (let index = reviewableFiles.length - 1; index >= 0; index -= 1) {
      if (isMixedScopeSuperpowersMarkdown(reviewableFiles[index].path, changedFiles)) {
        reviewableFiles.splice(index, 1);
      }
    }
  }

  return Object.freeze({
    reviewableFiles: Object.freeze(reviewableFiles.map(file => Object.freeze(file))),
    excludedFiles: Object.freeze(excludedFiles.map(file => Object.freeze(file))),
    complete: issues.size === 0,
    issues: Object.freeze([...issues].sort(compareText)),
  });
}

export function validateOpenCodeReviewRules(rules) {
  if (
    !isRecord(rules) ||
    rules.schema_version !== '1' ||
    !Array.isArray(rules.groups) ||
    !rules.groups.every(group =>
      isRecord(group) &&
      Number.isSafeInteger(group.group_id) &&
      group.group_id > 0 &&
      isNonEmptyString(group.source) &&
      isNonEmptyString(group.pattern) &&
      Array.isArray(group.files) &&
      group.files.every(isNonEmptyString) &&
      isNonEmptyString(group.rule)
    )
  ) {
    throw new Error('OCR_RULE_SCHEMA_INVALID');
  }

  return rules;
}
