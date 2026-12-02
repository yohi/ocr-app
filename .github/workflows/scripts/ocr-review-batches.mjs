// Pure helpers for batching reviewable files and merging batched results.
const SAFE_PATH = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value);

function splitSingleHunk(prefix, header, body, maxChars) {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(header);
  if (!match) throw new Error('DIFF_HUNK_UNSPLITTABLE');
  let nextOld = Number(match[1]);
  let nextNew = Number(match[3]);
  const suffix = match[5] ?? '';
  const render = (oldStart, oldCount, newStart, newCount) =>
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${suffix}`;
  const chunks = [];
  let currentBody = [];
  let currentOld = nextOld;
  let currentNew = nextNew;
  let oldCount = 0;
  let newCount = 0;
  const renderChunk = () => [...prefix, render(currentOld, oldCount, currentNew, newCount), ...currentBody].join('\n');
  const flush = () => {
    if (currentBody.length === 0) return;
    if (renderChunk().length > maxChars) throw new Error('DIFF_HUNK_UNSPLITTABLE');
    chunks.push(renderChunk());
  };
  for (const line of body) {
    let deltaOld = 0;
    let deltaNew = 0;
    if (line.startsWith('+')) deltaNew = 1;
    else if (line.startsWith('-')) deltaOld = 1;
    else if (!line.startsWith('\\')) { deltaOld = 1; deltaNew = 1; }
    const candidate = [...currentBody, line];
    const candidateLength = [...prefix,
      render(currentOld, oldCount + deltaOld, currentNew, newCount + deltaNew), ...candidate].join('\n').length;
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

export function splitDiffByHunks(diff, maxChars) {
  const lines = String(diff).split('\n');
  const hunkStarts = lines.reduce((found, line, index) => {
    if (line.startsWith('@@ ')) found.push(index);
    return found;
  }, []);
  if (hunkStarts.length === 0) {
    if (String(diff).length <= maxChars) return [String(diff)];
    throw new Error('DIFF_HUNK_UNSPLITTABLE');
  }
  const prefix = lines.slice(0, hunkStarts[0]);
  const chunks = [];
  for (let index = 0; index < hunkStarts.length; index += 1) {
    const end = index + 1 < hunkStarts.length ? hunkStarts[index + 1] : lines.length;
    chunks.push(...splitSingleHunk(prefix, lines[hunkStarts[index]], lines.slice(hunkStarts[index] + 1, end), maxChars));
  }
  return chunks;
}

export function groupFilesIntoBatches({ files, diffByFile, relations, limits } = {}) {
  const fileList = Array.isArray(files) ? files.filter(SAFE_PATH) : [];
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
