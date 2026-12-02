// Trust-side deterministic parsing of `git diff` output into per-file diff
// segments. Used by batch construction, structural extraction and validation.

export function decodeGitPath(token) {
  if (typeof token !== 'string' || token.length === 0) return null;
  if (!token.startsWith('"')) return token;
  if (!token.endsWith('"') || token.length < 2) return null;
  const bytes = [];
  for (let index = 1; index < token.length - 1; index += 1) {
    const char = token[index];
    if (char !== '\\') { bytes.push(...Buffer.from(char, 'utf8')); continue; }
    index += 1;
    const escaped = token[index];
    if (escaped === undefined) return null;
    if (escaped === 'n') bytes.push(0x0a);
    else if (escaped === 'r') bytes.push(0x0d);
    else if (escaped === 't') bytes.push(0x09);
    else if (escaped === '"') bytes.push(0x22);
    else if (escaped === '\\') bytes.push(0x5c);
    else if (/[0-7]/.test(escaped)) {
      const octal = token.slice(index, index + 3);
      if (!/^[0-7]{3}$/.test(octal)) return null;
      bytes.push(Number.parseInt(octal, 8));
      index += 2;
    } else return null;
  }
  try {
    const value = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function splitGitTokens(source) {
  const tokens = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const char of source) {
    if (escaped) { current += char; escaped = false; continue; }
    if (quoted) {
      current += char;
      if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') { current += char; quoted = true; continue; }
    if (/\s/.test(char)) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return quoted || escaped ? [] : tokens;
}

function splitGitHeader(header) {
  const tokens = splitGitTokens(header);
  if (tokens.length === 2) {
    const oldPath = decodePrefixed(tokens[0], 'a/');
    const newPath = decodePrefixed(tokens[1], 'b/');
    return oldPath && newPath ? [{ oldPath, newPath }] : [];
  }

  const candidates = [];
  let separator = header.indexOf(' b/');
  while (separator !== -1) {
    const oldPath = decodePrefixed(header.slice(0, separator), 'a/');
    const newPath = decodePrefixed(header.slice(separator + 1), 'b/');
    if (oldPath && newPath) candidates.push({ oldPath, newPath });
    separator = header.indexOf(' b/', separator + 1);
  }
  return candidates;
}

function stripPrefix(path, prefix) {
  return typeof path === 'string' && path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

function decodePrefixed(raw, prefix) {
  const decoded = decodeGitPath(raw);
  if (decoded === null) return null;
  return stripPrefix(decoded, prefix) ?? decoded;
}

function pathFromLine(line) {
  if (line.startsWith('+++ ')) return decodePrefixed(line.slice(4), 'b/');
  if (line.startsWith('--- ')) return decodePrefixed(line.slice(4), 'a/');
  if (line.startsWith('rename to ')) return decodeGitPath(line.slice('rename to '.length));
  if (line.startsWith('rename from ')) return decodeGitPath(line.slice('rename from '.length));
  return null;
}

export function parseReviewDiff(diff) {
  const byFile = new Map();
  const malformed = [];
  const segments = [];
  let current = null;
  const commit = () => {
    if (!current) return;
    const candidates = current.pathCandidates.filter(candidate =>
      (current.oldPathHint === null || current.oldPathHint === '/dev/null' || current.oldPathHint === candidate.oldPath)
      && (current.newPathHint === null || current.newPathHint === '/dev/null' || current.newPathHint === candidate.newPath)
      && (current.renameFrom === null || current.renameFrom === candidate.oldPath)
      && (current.renameTo === null || current.renameTo === candidate.newPath));
    const selected = candidates.length === 1 ? candidates[0] : null;
    const path = current.renameTo ?? (current.newPathHint === '/dev/null'
      ? selected?.oldPath : selected?.newPath);
    if (!selected || !path || path === '/dev/null') {
      malformed.push(current.header);
    } else {
      byFile.set(path, current.lines.join('\n'));
      segments.push({ path, lines: current.lines });
    }
    current = null;
  };
  for (const line of String(diff ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      commit();
      const header = line.slice('diff --git '.length);
      const pathCandidates = splitGitHeader(header);
      if (pathCandidates.length === 0) {
        malformed.push(line);
        current = null;
        continue;
      }
      current = {
        header: line, pathCandidates, oldPathHint: null, newPathHint: null,
        renameFrom: null, renameTo: null, lines: [line],
      };
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (line.startsWith('--- ')) current.oldPathHint = pathFromLine(line);
    else if (line.startsWith('+++ ')) current.newPathHint = pathFromLine(line);
    else if (line.startsWith('rename from ')) current.renameFrom = pathFromLine(line);
    else if (line.startsWith('rename to ')) current.renameTo = pathFromLine(line);
  }
  commit();
  return Object.freeze({
    byFile,
    files: Object.freeze([...byFile.keys()]),
    segments: Object.freeze(segments),
    malformed: Object.freeze(malformed),
  });
}

export function validateDiffCoverage({ diff, expectedPaths } = {}) {
  const parsed = parseReviewDiff(diff);
  const expected = Array.isArray(expectedPaths) ? expectedPaths : [];
  const missing = expected.filter(path => !parsed.byFile.has(path) || String(parsed.byFile.get(path)).trim() === '');
  return Object.freeze({
    ...parsed,
    missing: Object.freeze(missing),
    complete: missing.length === 0 && parsed.malformed.length === 0,
  });
}
