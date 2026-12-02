// Trust-side helper only. All CodeGraph output is untrusted PR-derived data:
// only fixed fields are formatted, never raw text or instructions.
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_SYMBOLS = 60;
const DEFAULT_BUDGET = 6000;
const SAFE_PATH = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value);
const SAFE_SYMBOL = /^[A-Za-z0-9_$#.\-]{1,128}$/;
const RELATIONS = new Set(['caller', 'callee', 'affected']);

function safeLine(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 10_000_000 ? value : null;
}

export function selectChangedSymbols({ symbols, hunks } = {}) {
  if (!Array.isArray(symbols) || !Array.isArray(hunks)) return [];
  const selected = [];
  for (const symbol of symbols) {
    if (!symbol || !SAFE_PATH(symbol.file) || !SAFE_SYMBOL.test(symbol.name ?? '')) continue;
    const start = safeLine(symbol.line);
    if (start === null) continue;
    const end = safeLine(symbol.endLine) ?? start;
    const overlaps = hunks.some(hunk => hunk?.file === symbol.file
      && safeLine(hunk.startLine) !== null && safeLine(hunk.endLine) !== null
      && hunk.startLine <= end && hunk.endLine >= start);
    if (overlaps) selected.push({ file: symbol.file, name: symbol.name, line: start });
  }
  return selected;
}

export function parseImpactJson(source, { maxSymbols = MAX_SYMBOLS } = {}) {
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    throw new Error('CODEGRAPH_IMPACT_INVALID');
  }
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error('CODEGRAPH_IMPACT_INVALID');
  }
  // Pinned CodeGraph 1.6.7: { symbol, targets, definitions:[{roots, edges}], affected:[{id,name,filePath,startLine}] }.
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || typeof value.symbol !== 'string' || !SAFE_SYMBOL.test(value.symbol)
    || !Array.isArray(value.affected) || value.affected.length > maxSymbols) {
    throw new Error('CODEGRAPH_IMPACT_INVALID');
  }
  const definitions = Array.isArray(value.definitions) ? value.definitions : [];
  const roots = new Set(definitions.flatMap(item => Array.isArray(item?.roots) ? item.roots : []));
  const edges = definitions.flatMap(item => Array.isArray(item?.edges) ? item.edges : []);
  const related = [];
  for (const item of value.affected) {
    if (!item || !SAFE_PATH(item.filePath) || !SAFE_SYMBOL.test(item.name ?? '')
      || safeLine(item.startLine) === null) continue;
    let relation = 'affected';
    if (roots.has(item.id) && edges.some(edge => edge?.source === item.id)) relation = 'callee';
    else if (edges.some(edge => edge?.target === item.id && roots.has(edge?.source))) relation = 'caller';
    else if (edges.some(edge => edge?.source === item.id && roots.has(edge?.target))) relation = 'caller';
    related.push({ file: item.filePath, symbol: item.name, line: item.startLine, relation });
  }
  return Object.freeze({ target: value.symbol, related: Object.freeze(related) });
}

const EVIDENCE_OPEN = '<codegraph_evidence>';
const EVIDENCE_CLOSE = '</codegraph_evidence>';

export function buildBatchEvidence({ evidences = [], budget = DEFAULT_BUDGET, maxSymbols = MAX_SYMBOLS } = {}) {
  const lines = [];
  for (const evidence of Array.isArray(evidences) ? evidences : []) {
    if (evidence === '' || evidence === null || evidence === undefined) continue;
    if (typeof evidence !== 'string' || !evidence.startsWith(EVIDENCE_OPEN) || !evidence.endsWith(EVIDENCE_CLOSE)) {
      throw new Error('CODEGRAPH_EVIDENCE_INVALID');
    }
    const inner = evidence.slice(EVIDENCE_OPEN.length, -EVIDENCE_CLOSE.length);
    for (const line of inner.split('\n')) {
      if (line.length > 0) lines.push(line);
    }
  }
  const selected = [];
  let length = 0;
  for (const line of lines.slice(0, maxSymbols)) {
    const added = selected.length === 0 ? line.length : length + 1 + line.length;
    if (added > budget) break;
    selected.push(line);
    length = added;
  }
  return `${EVIDENCE_OPEN}${selected.join('\n')}${EVIDENCE_CLOSE}`;
}

export function batchEvidenceWasTruncated({ evidences = [], budget = DEFAULT_BUDGET, maxSymbols = MAX_SYMBOLS } = {}) {
  const bounded = buildBatchEvidence({ evidences, budget, maxSymbols });
  const unbounded = buildBatchEvidence({
    evidences, budget: Number.MAX_SAFE_INTEGER, maxSymbols: Number.MAX_SAFE_INTEGER,
  });
  return bounded !== unbounded;
}

export function buildStructuralEvidence({ symbols, impacts, budget = DEFAULT_BUDGET } = {}) {
  const open = '<codegraph_evidence>';
  const close = '</codegraph_evidence>';
  const limit = Number.isSafeInteger(budget) && budget > 0 ? budget : DEFAULT_BUDGET;
  const lines = [];
  if (Array.isArray(symbols)) {
    for (const symbol of symbols.slice(0, MAX_SYMBOLS)) {
      if (!symbol || !SAFE_PATH(symbol.file) || !SAFE_SYMBOL.test(symbol.name ?? '')) continue;
      lines.push(`changed ${symbol.file}:${symbol.name}:${safeLine(symbol.line) ?? 0}`);
    }
  }
  if (Array.isArray(impacts)) {
    for (const impact of impacts.slice(0, MAX_SYMBOLS)) {
      if (!impact || !SAFE_SYMBOL.test(impact.target ?? '')) continue;
      for (const related of (Array.isArray(impact.related) ? impact.related : []).slice(0, MAX_SYMBOLS)) {
        if (!related || !SAFE_PATH(related.file) || !SAFE_SYMBOL.test(related.symbol ?? '')) continue;
        lines.push(`${impact.target} ${related.relation} ${related.file}:${related.symbol}:${safeLine(related.line) ?? 0}`);
        if (lines.length >= MAX_SYMBOLS) break;
      }
      if (lines.length >= MAX_SYMBOLS) break;
    }
  }
  let content = lines.join('\n').slice(0, limit);
  return `${open}${content}${close}`;
}
