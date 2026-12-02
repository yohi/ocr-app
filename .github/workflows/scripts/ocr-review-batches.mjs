// Pure helpers for batching reviewable files and merging batched results.
const SAFE_PATH = /^[A-Za-z0-9._@/+\- ]{1,256}$/;

function splitDiffByHunks(diff, maxChars) {
  const lines = String(diff).split('\n');
  const hunkStarts = lines.reduce((found, line, index) => {
    if (line.startsWith('@@ ')) found.push(index);
    return found;
  }, []);
  if (hunkStarts.length === 0) return [String(diff)];
  const headerLines = lines.slice(0, hunkStarts[0]);
  const header = headerLines.length > 1 || headerLines[0]?.startsWith('diff ') ? headerLines.join('\n') : '';
  const chunks = [];
  let current = header ? [header] : [];
  let currentLength = header.length;
  const flush = () => {
    if (current.length) chunks.push(current.join('\n'));
    current = [];
    currentLength = 0;
  };
  for (let i = 0; i < hunkStarts.length; i++) {
    const end = i + 1 < hunkStarts.length ? hunkStarts[i + 1] : lines.length;
    const segment = lines.slice(hunkStarts[i], end).join('\n');
    const added = current.length ? currentLength + 1 + segment.length : segment.length;
    if (current.length && added > maxChars) flush();
    current.push(segment);
    currentLength = current.length === 1 ? segment.length : currentLength + 1 + segment.length;
  }
  flush();
  return chunks;
}

export function groupFilesIntoBatches({ files, diffByFile, relations, limits } = {}) {
  const fileList = Array.isArray(files) ? files.filter(file => SAFE_PATH.test(file ?? '')) : [];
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
    batches.push({ files: [...current], chars: currentLength, diff: current.map(file => String(diffMap[file] ?? '')).join('') });
    current = [];
    currentLength = 0;
  };
  for (const group of groups.values()) {
    for (const file of group) {
      const diff = String(diffMap[file] ?? '');
      if (diff.length > maxChars) {
        flush();
        for (const chunk of splitDiffByHunks(diff, maxChars)) {
          batches.push({ files: [file], chars: chunk.length, diff: chunk });
        }
        continue;
      }
      const added = currentLength + diff.length;
      if (current.length && (added > maxChars || current.length >= maxFiles)) flush();
      current.push(file);
      currentLength = currentLength + diff.length;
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
  if (expected.length === 0 || !Array.isArray(results) || results.length === 0) {
    return { status: 'skipped', coverage: 0, findings: [], message: 'REVIEW_SKIPPED_NO_REVIEWABLE_FILES' };
  }
  const allowed = new Set(expected);
  const batchResults = Array.isArray(results) ? results : [];
  const covered = new Set();
  const findings = [];
  const seen = new Set();
  let complete = batchResults.length > 0;
  for (const result of batchResults) {
    if (!result || result.status !== 'success') complete = false;
    if (typeof result?.message === 'string' && /<truncated\s+\d+\s+bytes>/i.test(result.message)) complete = false;
    for (const path of Array.isArray(result?.files) ? result.files : []) {
      if (allowed.has(path)) covered.add(path);
    }
    for (const finding of Array.isArray(result?.findings) ? result.findings : []) {
      if (!finding || !allowed.has(finding.path) || !Number.isSafeInteger(finding.line)
        || typeof finding.message !== 'string') continue;
      const key = `${finding.path}:${finding.line}:${finding.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  }
  complete = complete && allFilesCovered({
    batches: batchResults.map(result => ({ files: Array.isArray(result?.files) ? result.files : [] })),
    expectedPaths: expected,
  });
  const coverage = expected.length === 0 ? (complete ? 1 : 0) : covered.size / expected.length;
  return {
    status: complete ? 'success' : 'failed',
    coverage: complete ? 1 : coverage,
    findings,
    message: complete ? '' : 'BATCH_REVIEW_INCOMPLETE',
  };
}
