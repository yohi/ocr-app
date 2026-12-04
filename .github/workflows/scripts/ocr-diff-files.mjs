// Trust-side deterministic parsing of `git diff` output into per-file diff
// segments. Used by batch construction, structural extraction and validation.

import { createHash } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(nodeExecFile);
const SHA_PATTERN = /^[0-9a-f]{40}$/i;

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
    const newFileMode = current.lines.some(line => line.startsWith('new file mode '));
    const deletedFileMode = current.lines.some(line => line.startsWith('deleted file mode '));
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
      const oldPath = current.oldPathHint === '/dev/null' || newFileMode ? null : selected.oldPath;
      const newPath = current.newPathHint === '/dev/null' || deletedFileMode ? null : selected.newPath;
      const oldMode = current.lines.find(line => line.startsWith('old mode '))?.slice('old mode '.length) ?? null;
      const newMode = current.lines.find(line => line.startsWith('new mode '))?.slice('new mode '.length) ?? null;
      const status = current.renameFrom !== null ? 'renamed'
        : current.copyFrom !== null ? 'copied'
          : oldPath === null ? 'added'
            : newPath === null ? 'deleted'
              : oldMode !== null && newMode !== null && oldMode !== newMode ? 'mode_changed'
                : 'modified';
      byFile.set(path, current.lines.join('\n'));
      segments.push({ path, oldPath, newPath, status, oldMode, newMode, lines: current.lines });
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
        renameFrom: null, renameTo: null, copyFrom: null, copyTo: null, inHunk: false, lines: [line],
      };
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (!current.inHunk && line.startsWith('@@ ')) current.inHunk = true;
    else if (!current.inHunk && line.startsWith('--- ')) current.oldPathHint = pathFromLine(line);
    else if (!current.inHunk && line.startsWith('+++ ')) current.newPathHint = pathFromLine(line);
    else if (line.startsWith('rename from ')) current.renameFrom = pathFromLine(line);
    else if (line.startsWith('rename to ')) current.renameTo = pathFromLine(line);
    else if (line.startsWith('copy from ')) current.copyFrom = decodeGitPath(line.slice('copy from '.length));
    else if (line.startsWith('copy to ')) current.copyTo = decodeGitPath(line.slice('copy to '.length));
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

export function parseGitNameStatus(output) {
  const tokens = String(output ?? '').split('\0');
  if (tokens.at(-1) === '') tokens.pop();
  const files = [];
  const issues = [];
  let index = 0;

  while (index < tokens.length) {
    const rawStatus = tokens[index++];
    if (!rawStatus) {
      issues.push('CHANGE_STATUS_EMPTY');
      break;
    }

    const code = rawStatus[0];
    let oldPath;
    let newPath;
    let status;
    if (code === 'R' || code === 'C') {
      if (!/^.[0-9]{1,3}$/.test(rawStatus) || index + 1 >= tokens.length) {
        issues.push('CHANGE_STATUS_RENAME_INVALID');
        break;
      }
      oldPath = tokens[index++];
      newPath = tokens[index++];
      status = code === 'R' ? 'renamed' : 'copied';
    } else {
      const path = tokens[index++];
      if (!path) {
        issues.push('CHANGE_STATUS_PATH_INVALID');
        break;
      }
      if (code === 'A') {
        oldPath = null;
        newPath = path;
        status = 'added';
      } else if (code === 'D') {
        oldPath = path;
        newPath = null;
        status = 'deleted';
      } else if (code === 'M') {
        oldPath = path;
        newPath = path;
        status = 'modified';
      } else if (code === 'T') {
        oldPath = path;
        newPath = path;
        status = 'type_changed';
      } else {
        issues.push('CHANGE_STATUS_UNSUPPORTED');
        continue;
      }
    }

    if (!oldPath && !newPath) {
      issues.push('CHANGE_STATUS_PATH_INVALID');
      continue;
    }
    const path = newPath ?? oldPath;
    if (!path || path.includes('\0')) {
      issues.push('CHANGE_STATUS_PATH_INVALID');
      continue;
    }
    files.push({ path, oldPath, newPath, status });
  }

  return Object.freeze({
    files: Object.freeze(files),
    complete: issues.length === 0,
    issues: Object.freeze([...new Set(issues)]),
  });
}

function parseGitNumstat(output) {
  const tokens = String(output ?? '').split('\0');
  if (tokens.at(-1) === '') tokens.pop();
  const records = [];
  const issues = [];
  let index = 0;
  const parseCount = value =>
    /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;

  while (index < tokens.length) {
    const entry = tokens[index++];
    const firstTab = entry.indexOf('\t');
    const secondTab = entry.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) {
      issues.push('CHANGE_NUMSTAT_INVALID');
      break;
    }
    const insertionCount = entry.slice(0, firstTab);
    const deletionCount = entry.slice(firstTab + 1, secondTab);
    const binary = insertionCount === '-' && deletionCount === '-';
    const insertions = binary ? 0 : parseCount(insertionCount);
    const deletions = binary ? 0 : parseCount(deletionCount);
    let path = entry.slice(secondTab + 1);
    let oldPath = path || null;
    let newPath = path || null;
    if (!path) {
      if (index + 1 >= tokens.length) {
        issues.push('CHANGE_NUMSTAT_RENAME_INVALID');
        break;
      }
      oldPath = tokens[index++];
      newPath = tokens[index++];
    }
    if (insertions === undefined || deletions === undefined || (!oldPath && !newPath)) {
      issues.push('CHANGE_NUMSTAT_INVALID');
      continue;
    }
    records.push({
      oldPath,
      newPath,
      insertions,
      deletions,
      ...(binary ? { binary: true } : {}),
    });
  }

  return { records, complete: issues.length === 0, issues };
}

async function executeGit(command, args, { cwd }) {
  if (command !== 'git') throw new Error('OCR_CHANGE_LEDGER_COMMAND_INVALID');
  const { stdout } = await execFile(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

export async function readChangedFiles({ snapshots, cwd, runCommand = executeGit } = {}) {
  if (
    !snapshots ||
    !SHA_PATTERN.test(snapshots.mergeBaseSha ?? '') ||
    !SHA_PATTERN.test(snapshots.headSha ?? '') ||
    !cwd
  ) {
    throw new Error('OCR_CHANGE_LEDGER_INPUT_INVALID');
  }

  const diffArgs = [
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color',
    '--find-renames', snapshots.mergeBaseSha.toLowerCase(), snapshots.headSha.toLowerCase(), '--',
  ];
  let statusOutput;
  let numstatOutput;
  try {
    statusOutput = await runCommand('git', [...diffArgs.slice(0, -1), '--name-status', '-z', ...diffArgs.slice(-1)], { cwd });
    numstatOutput = await runCommand('git', [...diffArgs.slice(0, -1), '--numstat', '-z', ...diffArgs.slice(-1)], { cwd });
  } catch {
    throw new Error('OCR_CHANGE_LEDGER_GIT_FAILED');
  }

  const statuses = parseGitNameStatus(statusOutput);
  const numstat = parseGitNumstat(numstatOutput);
  if (!statuses.complete || !numstat.complete || statuses.files.length !== numstat.records.length) {
    throw new Error('OCR_CHANGE_LEDGER_INVALID');
  }

  const statsByPair = new Map();
  for (const stats of numstat.records) {
    const key = `${stats.oldPath ?? ''}\0${stats.newPath ?? ''}`;
    if (statsByPair.has(key)) throw new Error('OCR_CHANGE_LEDGER_INVALID');
    statsByPair.set(key, stats);
  }

  const changedFiles = [];
  for (const file of statuses.files) {
    const exactKey = `${file.oldPath ?? ''}\0${file.newPath ?? ''}`;
    const stats = statsByPair.get(exactKey) ??
      (file.status === 'renamed' || file.status === 'copied' ? null
        : statsByPair.get(`${file.path}\0${file.path}`));
    if (
      !stats ||
      !Number.isSafeInteger(stats.insertions) ||
      !Number.isSafeInteger(stats.deletions)
    ) {
      throw new Error('OCR_CHANGE_LEDGER_STATS_UNAVAILABLE');
    }
    statsByPair.delete(`${stats.oldPath ?? ''}\0${stats.newPath ?? ''}`);
    changedFiles.push({
      ...file,
      insertions: stats.insertions,
      deletions: stats.deletions,
      ...(stats.binary === true ? { binary: true } : {}),
    });
  }
  if (statsByPair.size > 0) throw new Error('OCR_CHANGE_LEDGER_INVALID');
  return Object.freeze(changedFiles.map(file => Object.freeze(file)));
}

function isValidSnapshotIdentity(snapshots) {
  return snapshots && ['baseTipSha', 'mergeBaseSha', 'headSha']
    .every(key => SHA_PATTERN.test(snapshots[key] ?? ''));
}

function changeRecordId(snapshots, record, ordinal) {
  const identity = JSON.stringify({
    baseTipSha: snapshots.baseTipSha.toLowerCase(),
    mergeBaseSha: snapshots.mergeBaseSha.toLowerCase(),
    headSha: snapshots.headSha.toLowerCase(),
    path: record.path,
    oldPath: record.oldPath,
    newPath: record.newPath,
    side: record.side,
    line: record.line,
    kind: record.kind,
    content: record.content,
    ordinal,
  });
  return createHash('sha256').update(identity, 'utf8').digest('hex');
}

export function extractChangeRecords({ diff, snapshots } = {}) {
  if (!isValidSnapshotIdentity(snapshots) || typeof diff !== 'string') {
    return Object.freeze({
      records: Object.freeze([]),
      complete: false,
      issues: Object.freeze(['CHANGE_RECORD_INPUT_INVALID']),
    });
  }

  const parsed = parseReviewDiff(diff);
  const records = [];
  const issues = [];
  const ordinals = new Map();
  const addRecord = ({ path, oldPath, newPath, side, line, kind, content }) => {
    const record = { path, oldPath, newPath, side, line, kind, content };
    const key = JSON.stringify(record);
    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    records.push({ id: changeRecordId(snapshots, record, ordinal), ...record });
  };

  if (parsed.malformed.length > 0) issues.push('CHANGE_DIFF_AMBIGUOUS');
  for (const segment of parsed.segments) {
    let oldLine = null;
    let newLine = null;
    let inHunk = false;
    let hasLineChanges = false;
    for (const line of segment.lines) {
      const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        inHunk = true;
        continue;
      }
      if (!inHunk || line === '' || line.startsWith('\\')) continue;
      if (line[0] === '+') {
        hasLineChanges = true;
        addRecord({
          path: segment.path, oldPath: segment.oldPath, newPath: segment.newPath,
          side: 'head', line: newLine, kind: 'add', content: line.slice(1),
        });
        newLine += 1;
      } else if (line[0] === '-') {
        hasLineChanges = true;
        addRecord({
          path: segment.path, oldPath: segment.oldPath, newPath: segment.newPath,
          side: 'base', line: oldLine, kind: 'delete', content: line.slice(1),
        });
        oldLine += 1;
      } else if (line[0] === ' ') {
        oldLine += 1;
        newLine += 1;
      } else {
        issues.push('CHANGE_HUNK_LINE_INVALID');
        inHunk = false;
      }
    }

    if (segment.status === 'renamed' && segment.oldPath && segment.newPath) {
      addRecord({
        path: segment.path, oldPath: segment.oldPath, newPath: segment.newPath,
        side: 'head', line: null, kind: 'rename',
        content: `${segment.oldPath} -> ${segment.newPath}`,
      });
    }
    if (segment.status === 'copied' && segment.oldPath && segment.newPath) {
      addRecord({
        path: segment.path, oldPath: segment.oldPath, newPath: segment.newPath,
        side: 'head', line: null, kind: 'copy',
        content: `${segment.oldPath} -> ${segment.newPath}`,
      });
    }
    if (segment.oldMode && segment.newMode && segment.oldMode !== segment.newMode) {
      addRecord({
        path: segment.path, oldPath: segment.oldPath, newPath: segment.newPath,
        side: 'head', line: null, kind: 'mode',
        content: `${segment.oldMode} -> ${segment.newMode}`,
      });
    }
    if (!hasLineChanges && segment.status === 'added') {
      addRecord({
        path: segment.path, oldPath: segment.oldPath, newPath: segment.newPath,
        side: 'head', line: null, kind: 'file', content: 'added',
      });
    }
    if (!hasLineChanges && segment.status === 'deleted') {
      addRecord({
        path: segment.path, oldPath: segment.oldPath, newPath: segment.newPath,
        side: 'base', line: null, kind: 'file', content: 'deleted',
      });
    }
    if (!hasLineChanges && segment.lines.some(line => line.startsWith('Binary files ') || line === 'GIT binary patch')) {
      addRecord({
        path: segment.path, oldPath: segment.oldPath, newPath: segment.newPath,
        side: 'head', line: null, kind: 'binary', content: 'binary change',
      });
    }
  }

  return Object.freeze({
    records: Object.freeze(records.map(record => Object.freeze(record))),
    complete: issues.length === 0 && parsed.malformed.length === 0,
    issues: Object.freeze([...new Set(issues)]),
  });
}
