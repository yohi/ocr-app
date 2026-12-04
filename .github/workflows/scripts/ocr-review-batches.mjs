// Pure helpers for batching reviewable files and merging batched results.
import { extractChangeRecords, parseReviewDiff } from './ocr-diff-files.mjs';

const SAFE_PATH = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value);
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const COVERAGE_SNAPSHOT = {
  baseTipSha: 'd'.repeat(40),
  mergeBaseSha: 'b'.repeat(40),
  headSha: 'a'.repeat(40),
};

function splitSingleHunk(prefix, header, body, maxChars) {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(header);
  if (!match) throw new Error('DIFF_HUNK_UNSPLITTABLE');
  let nextOld = Number(match[1]);
  let nextNew = Number(match[3]);
  const suffix = match[5] ?? '';
  const render = (oldStart, oldCount, newStart, newCount, compact = false) => {
    const range = (start, count) =>
      compact && count === 1 ? String(start) : `${start},${count}`;
    return `@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@${suffix}`;
  };
  const chunks = [];
  let chunkPrefix = prefix;
  let currentBody = [];
  let currentOld = nextOld;
  let currentNew = nextNew;
  let oldCount = 0;
  let newCount = 0;
  const renderChunk = (
    body = currentBody,
    oldStart = currentOld,
    oldLength = oldCount,
    newStart = currentNew,
    newLength = newCount,
  ) => {
    const renderWith = compact =>
      [...chunkPrefix, render(oldStart, oldLength, newStart, newLength, compact), ...body].join('\n');
    const full = renderWith(false);
    return full.length <= maxChars ? full : renderWith(true);
  };
  const flush = () => {
    if (currentBody.length === 0) return;
    if (renderChunk().length > maxChars) throw new Error('DIFF_HUNK_UNSPLITTABLE');
    chunks.push(renderChunk());
    chunkPrefix = removeRepeatedFileChangeMetadata(prefix.join('\n')).split('\n');
  };
  for (const line of body) {
    let deltaOld = 0;
    let deltaNew = 0;
    if (line.startsWith('+')) deltaNew = 1;
    else if (line.startsWith('-')) deltaOld = 1;
    else if (!line.startsWith('\\')) { deltaOld = 1; deltaNew = 1; }
    const candidate = [...currentBody, line];
    const candidateLength = renderChunk(
      candidate,
      currentOld,
      oldCount + deltaOld,
      currentNew,
      newCount + deltaNew,
    ).length;
    if (currentBody.length > 0 && candidateLength > maxChars) {
      flush();
      currentBody = [];
      currentOld = nextOld;
      currentNew = nextNew;
      oldCount = 0;
      newCount = 0;
    }
    currentBody.push(line);
    oldCount += deltaOld;
    newCount += deltaNew;
    nextOld += deltaOld;
    nextNew += deltaNew;
    if (renderChunk().length > maxChars) throw new Error('DIFF_HUNK_UNSPLITTABLE');
  }
  flush();
  return chunks;
}

function removeRepeatedFileChangeMetadata(diff) {
  const recordMetadata = [
    'rename from ',
    'rename to ',
    'copy from ',
    'copy to ',
    'old mode ',
    'new mode ',
    'new file mode ',
    'deleted file mode ',
  ];
  return diff.split('\n')
    .filter(line => !recordMetadata.some(prefix => line.startsWith(prefix)))
    .join('\n');
}

export function splitDiffByHunks(diff, maxChars) {
  const source = String(diff);
  const lines = source.split('\n');
  if (source.endsWith('\n')) lines.pop();
  const hunkStarts = lines.reduce((found, line, index) => {
    if (line.startsWith('@@ ')) found.push(index);
    return found;
  }, []);
  if (hunkStarts.length === 0) {
    if (String(diff).length <= maxChars) return [String(diff)];
    throw new Error('DIFF_HUNK_UNSPLITTABLE');
  }
  const prefix = lines.slice(0, hunkStarts[0]);
  const repeatedPrefix = removeRepeatedFileChangeMetadata(prefix.join('\n')).split('\n');
  const chunks = [];
  for (let index = 0; index < hunkStarts.length; index += 1) {
    const end = index + 1 < hunkStarts.length ? hunkStarts[index + 1] : lines.length;
    chunks.push(...splitSingleHunk(
      index === 0 ? prefix : repeatedPrefix,
      lines[hunkStarts[index]],
      lines.slice(hunkStarts[index] + 1, end),
      maxChars,
    ));
  }
  return chunks;
}

export function groupFilesIntoBatches({ files, diffByFile, relations, limits } = {}) {
  const fileList = Array.isArray(files) ? [...new Set(files.filter(SAFE_PATH))] : [];
  const diffMap = diffByFile && typeof diffByFile === 'object' ? diffByFile : {};
  const maxChars = Number.isSafeInteger(limits?.maxDiffChars) && limits.maxDiffChars > 0 ? limits.maxDiffChars : 20_000;
  const maxFiles = Number.isSafeInteger(limits?.maxFilesPerBatch) && limits.maxFilesPerBatch > 0 ? limits.maxFilesPerBatch : 10;
  const parent = new Map(fileList.map(file => [file, file]));
  const find = file => {
    let root = file;
    while (parent.get(root) !== root) root = parent.get(root);
    return root;
  };
  for (const relation of Array.isArray(relations) ? relations : []) {
    const a = relation?.from;
    const b = relation?.to;
    if (!parent.has(a) || !parent.has(b)) continue;
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootB, rootA);
  }
  const groups = new Map();
  for (const file of fileList) {
    const root = find(file);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(file);
  }
  const batches = [];
  let current = [];
  let currentLength = 0;
  const flush = () => {
    if (!current.length) return;
    batches.push({
      files: [...current], chars: currentLength, diff: current.map(file => String(diffMap[file] ?? '')).join('\n'),
      diffPresent: current.every(file => typeof diffMap[file] === 'string' && diffMap[file].trim().length > 0),
    });
    current = [];
    currentLength = 0;
  };
  for (const group of groups.values()) {
    const groupDiffs = group.map(file => String(diffMap[file] ?? ''));
    const groupLength = groupDiffs.reduce((length, diff) => length + diff.length, 0) +
      Math.max(0, group.length - 1);
    const groupFitsTogether = group.length <= maxFiles &&
      groupLength <= maxChars &&
      groupDiffs.every(diff => diff.length <= maxChars);
    if (groupFitsTogether) {
      const addedLength = currentLength + groupLength + (current.length > 0 ? 1 : 0);
      if (
        current.length > 0 &&
        (addedLength > maxChars || current.length + group.length > maxFiles)
      ) flush();
      for (let index = 0; index < group.length; index += 1) {
        const file = group[index];
        current.push(file);
        currentLength += groupDiffs[index].length + (current.length > 1 ? 1 : 0);
      }
      continue;
    }

    flush();
    for (const file of group) {
      const diff = String(diffMap[file] ?? '');
      if (diff.length > maxChars) {
        flush();
        for (const chunk of splitDiffByHunks(diff, maxChars)) {
          batches.push({ files: [file], chars: chunk.length, diff: chunk, diffPresent: chunk.trim().length > 0 });
        }
        continue;
      }
      const added = currentLength + diff.length + (current.length > 0 ? 1 : 0);
      if (current.length && (added > maxChars || current.length >= maxFiles)) flush();
      current.push(file);
      currentLength += diff.length + (current.length > 1 ? 1 : 0);
    }
    flush();
  }
  flush();
  const batchedFiles = new Set(batches.flatMap(batch => batch.files));
  return { batches, uncovered: fileList.filter(file => !batchedFiles.has(file)) };
}

export function allFilesCovered({ batches, expectedPaths } = {}) {
  const expected = Array.isArray(expectedPaths) ? expectedPaths : [];
  if (expected.length === 0) return true;
  const covered = new Set((Array.isArray(batches) ? batches : []).flatMap(batch => batch?.files ?? []));
  return expected.every(path => covered.has(path));
}

function recordPayloadKey(record) {
  return JSON.stringify({
    path: record?.path ?? null,
    oldPath: record?.oldPath ?? null,
    newPath: record?.newPath ?? null,
    side: record?.side ?? null,
    line: record?.line ?? null,
    kind: record?.kind ?? null,
    content: record?.content ?? null,
  });
}

export function verifyChangeCoverage({ expectedRecords, batches } = {}) {
  const expected = Array.isArray(expectedRecords) ? expectedRecords : [];
  const batchList = Array.isArray(batches) ? batches : [];
  const missing = [];
  const unexpected = [];
  const duplicate = new Set();
  const expectedByPayload = new Map();
  const expectedIds = new Set();
  let inputValid = Array.isArray(expectedRecords) && Array.isArray(batches);

  for (const record of expected) {
    if (!record || typeof record.id !== 'string' || record.id.length === 0) {
      inputValid = false;
      continue;
    }
    if (expectedIds.has(record.id)) {
      inputValid = false;
      duplicate.add(record.id);
    }
    expectedIds.add(record.id);
    const key = recordPayloadKey(record);
    const values = expectedByPayload.get(key) ?? [];
    values.push(record.id);
    expectedByPayload.set(key, values);
  }

  const seenIds = new Set();
  const claimedIds = new Set();
  for (let batchIndex = 0; batchIndex < batchList.length; batchIndex += 1) {
    const batch = batchList[batchIndex];
    if (!batch || typeof batch.diff !== 'string') {
      unexpected.push({ batchIndex, reason: 'BATCH_DIFF_INVALID' });
      continue;
    }
    const parsed = extractChangeRecords({
      diff: batch.diff,
      snapshots: COVERAGE_SNAPSHOT,
    });
    if (!parsed.complete) unexpected.push({ batchIndex, reason: 'BATCH_DIFF_INVALID' });
    if (batch.files !== undefined) {
      const diffFiles = parseReviewDiff(batch.diff).files;
      if (
        !Array.isArray(batch.files) ||
        batch.files.some(path => !SAFE_PATH(path)) ||
        new Set(batch.files).size !== batch.files.length ||
        batch.files.length !== diffFiles.length ||
        diffFiles.some(path => !batch.files.includes(path))
      ) {
        unexpected.push({ batchIndex, reason: 'BATCH_FILE_SCOPE_MISMATCH' });
      }
    }
    const derivedIds = [];
    for (const record of parsed.records) {
      const key = recordPayloadKey(record);
      const candidates = expectedByPayload.get(key) ?? [];
      const id = candidates.find(candidate => !seenIds.has(candidate));
      if (!id) {
        const prior = candidates[0];
        if (prior) duplicate.add(prior);
        else unexpected.push({ batchIndex, reason: 'DIFF_RECORD_UNEXPECTED' });
        continue;
      }
      seenIds.add(id);
      derivedIds.push(id);
    }

    if (!Array.isArray(batch.recordIds)) {
      unexpected.push({ batchIndex, reason: 'BATCH_RECORD_IDS_INVALID' });
      continue;
    }
    for (const id of batch.recordIds) {
      if (typeof id !== 'string' || id.length === 0 || !expectedIds.has(id)) {
        unexpected.push({ batchIndex, reason: 'BATCH_RECORD_ID_UNEXPECTED' });
        continue;
      }
      if (claimedIds.has(id)) duplicate.add(id);
      claimedIds.add(id);
    }
    if (
      batch.recordIds.length !== derivedIds.length ||
      batch.recordIds.some((id, index) => id !== derivedIds[index])
    ) {
      unexpected.push({ batchIndex, reason: 'BATCH_RECORD_IDS_MISMATCH' });
    }
  }

  for (const record of expected) {
    if (typeof record?.id === 'string' && !seenIds.has(record.id)) missing.push(record.id);
  }
  const duplicateIds = [...duplicate].sort(compareText);
  return Object.freeze({
    complete: inputValid &&
      missing.length === 0 &&
      unexpected.length === 0 &&
      duplicateIds.length === 0,
    missing: Object.freeze(missing),
    unexpected: Object.freeze(unexpected.map(item => Object.freeze(item))),
    duplicate: Object.freeze(duplicateIds),
  });
}

export function mergeBatchResults({ results, expectedPaths } = {}) {
  const expected = Array.isArray(expectedPaths) ? expectedPaths : [];
  if (expected.length === 0) {
    return { status: 'skipped', coverage: 0, findings: [], message: 'REVIEW_SKIPPED_NO_REVIEWABLE_FILES' };
  }
  if (!Array.isArray(results) || results.length === 0) {
    return { status: 'failed', coverage: 0, findings: [], message: 'BATCH_REVIEW_INCOMPLETE' };
  }
  const allowed = new Set(expected);
  const batchResults = results;
  const covered = new Set();
  const findings = [];
  const seen = new Set();
  let complete = true;
  for (const result of batchResults) {
    const valid = Boolean(result && result.status === 'success' && result.coverage === 1
      && Array.isArray(result.findings) && typeof result.message === 'string'
      && (result.schema_version === undefined || result.schema_version === '1.0')
      && result.diffPresent === true
      && !/(<truncated\s+\d+\s+bytes>|REVIEW_INPUT_INCOMPLETE)/i.test(result.message));
    if (!valid) { complete = false; continue; }
    for (const path of Array.isArray(result.files) ? result.files : []) {
      if (allowed.has(path)) covered.add(path);
    }
    for (const finding of result.findings) {
      if (!finding || !allowed.has(finding.path) || !Number.isSafeInteger(finding.line)
        || typeof finding.message !== 'string') continue;
      const key = `${finding.path}:${finding.line}:${finding.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  }
  complete = complete && expected.every(path => covered.has(path));
  const coverage = expected.length === 0 ? (complete ? 1 : 0) : covered.size / expected.length;
  return {
    status: complete ? 'success' : 'failed',
    coverage: complete ? 1 : coverage,
    findings,
    message: complete ? '' : 'BATCH_REVIEW_INCOMPLETE',
  };
}
