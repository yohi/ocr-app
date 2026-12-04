// Trust-side helper only. All CodeGraph output is untrusted PR-derived data:
// only fixed fields are formatted, never raw text or instructions.
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_SYMBOLS = 60;
const DEFAULT_BUDGET = 6000;
const SAFE_PATH = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value);
const SAFE_SYMBOL = /^[A-Za-z0-9_$#.\-]{1,128}$/;
const SAFE_GRAPH_KIND = /^[A-Za-z0-9_$#.-]{1,64}$/;
const RELATIONS = new Set(['caller', 'callee', 'affected']);

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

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

function isGraphId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function graphNode(item, id = item?.id) {
  if (!isGraphId(id) || !item || typeof item !== 'object') return null;
  const file = SAFE_PATH(item.filePath) ? item.filePath : null;
  const line = safeLine(item.startLine);
  const kind = typeof item.kind === 'string' && item.kind.length <= 64 ? item.kind : null;
  const name = typeof item.name === 'string' && (
    SAFE_SYMBOL.test(item.name) ||
    ((kind === 'file' || item.name === file) && SAFE_PATH(item.name))
  ) ? item.name : null;
  return Object.freeze({
    id,
    name,
    kind,
    file,
    line,
  });
}

function safeSummaryPath(value) {
  return SAFE_PATH(value) &&
    !value.startsWith('/') &&
    !value.startsWith('\\') &&
    !/^[a-z]:/i.test(value) &&
    !value.includes('\\') &&
    value.split('/').every(segment =>
      segment.length > 0 && segment !== '.' && segment !== '..');
}

function graphSummaryNode(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const file = safeSummaryPath(item.filePath) ? item.filePath : null;
  const line = safeLine(item.startLine);
  if (
    item.kind !== undefined &&
    item.kind !== null &&
    (typeof item.kind !== 'string' || !SAFE_GRAPH_KIND.test(item.kind))
  ) return null;
  const kind = item.kind ?? null;
  const name = typeof item.name === 'string' && (
    SAFE_SYMBOL.test(item.name) ||
    (kind === 'file' && (item.name === file || safeSummaryPath(item.name)))
  ) ? item.name : null;
  if (!file || line === null || !name) return null;
  return Object.freeze({ id: null, name, kind, file, line });
}

function summaryIdentity(node) {
  return `${node.file}\0${node.name}\0${node.line}`;
}

function validConfidence(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value : null;
}

function parseImpactValue(impactJson) {
  if (typeof impactJson === 'string') {
    if (Buffer.byteLength(impactJson, 'utf8') > MAX_SOURCE_BYTES) return null;
    try {
      return JSON.parse(impactJson);
    } catch {
      return null;
    }
  }
  return impactJson;
}

export function parseGraphRelations({ impactJson, anchor, maxSymbols = MAX_SYMBOLS } = {}) {
  const issues = new Set();
  const relations = [];
  const value = parseImpactValue(impactJson);
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !Array.isArray(value.definitions) ||
    !Number.isSafeInteger(maxSymbols) ||
    maxSymbols < 1
  ) {
    return Object.freeze({
      relations: Object.freeze([]),
      issues: Object.freeze(['IMPACT_SCHEMA_INVALID']),
    });
  }

  const anchorId = typeof anchor === 'string' ? anchor : anchor?.id;
  if (!isGraphId(anchorId)) {
    return Object.freeze({
      relations: Object.freeze([]),
      issues: Object.freeze(['ANCHOR_ID_MISSING']),
    });
  }

  const seen = new Set();
  definitions: for (const definition of value.definitions) {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      issues.add('DEFINITION_INVALID');
      continue;
    }
    const roots = Array.isArray(definition.roots) ? definition.roots : [];
    const definitionId = definition.definition?.id;
    if (!roots.includes(anchorId) && definitionId !== anchorId) continue;

    const nodes = new Map();
    if (Array.isArray(definition.affected)) {
      for (const item of definition.affected) {
        const node = graphNode(item);
        if (node) nodes.set(node.id, node);
      }
    }
    const target = graphNode(definition.definition);
    if (target) nodes.set(target.id, target);
    if (!nodes.has(anchorId) && anchor && typeof anchor === 'object') {
      nodes.set(anchorId, graphNode({
        name: anchor.name,
        kind: anchor.kind,
        filePath: anchor.file ?? anchor.filePath,
        startLine: anchor.line ?? anchor.startLine,
      }, anchorId));
    }
    const edges = Array.isArray(definition.edges) ? definition.edges : [];
    for (const edge of edges) {
      if (
        !edge ||
        typeof edge !== 'object' ||
        !isGraphId(edge.source) ||
        !isGraphId(edge.target) ||
        typeof edge.kind !== 'string' ||
        edge.kind.length === 0 ||
        edge.kind.length > 64
      ) {
        issues.add('EDGE_INVALID');
        continue;
      }
      const outgoing = edge.source === anchorId;
      const incoming = edge.target === anchorId;
      if (!outgoing && !incoming) continue;
      const from = nodes.get(edge.source);
      const to = nodes.get(edge.target);
      if (!from || !to) {
        issues.add('EDGE_ENDPOINT_UNRESOLVED');
        continue;
      }
      const direction = outgoing ? 'outgoing' : 'incoming';
      const role = edge.kind === 'calls' ? (outgoing ? 'callee' : 'caller') : 'related';
      const key = `${edge.source}\0${edge.target}\0${edge.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      relations.push(Object.freeze({
        from,
        to,
        kind: edge.kind,
        direction,
        role,
        confidence: validConfidence(edge.metadata?.confidence),
      }));
      if (relations.length >= maxSymbols) {
        issues.add('RELATION_LIMIT');
        break definitions;
      }
    }
  }

  return Object.freeze({
    relations: Object.freeze(relations),
    issues: Object.freeze([...issues].sort(compareText)),
  });
}

export function parseImpactJson(source, { maxSymbols = MAX_SYMBOLS, anchor } = {}) {
  const value = parseImpactValue(source);
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    typeof value.symbol !== 'string' ||
    !SAFE_SYMBOL.test(value.symbol) ||
    !Array.isArray(value.definitions) ||
    !Number.isSafeInteger(maxSymbols) ||
    maxSymbols < 1 ||
    value.definitions.length > maxSymbols ||
    (Array.isArray(value.affected) && value.affected.length > maxSymbols) ||
    value.definitions.some(definition =>
      Array.isArray(definition?.affected) && definition.affected.length > maxSymbols)
  ) {
    throw new Error('CODEGRAPH_IMPACT_INVALID');
  }

  const anchorFile = typeof anchor?.file === 'string' ? anchor.file : anchor?.filePath;
  const anchorLine = safeLine(anchor?.startLine ?? anchor?.line);
  const anchorName = typeof anchor?.name === 'string' ? anchor.name : value.symbol;
  const matchesAnchor = item => item?.name === anchorName &&
    (anchorFile === undefined || item.filePath === anchorFile) &&
    (anchorLine === null || item.startLine === anchorLine);
  const targets = (Array.isArray(value.targets) ? value.targets : [])
    .filter(item => matchesAnchor(item) && isGraphId(item?.id));
  const definitionCandidates = value.definitions.filter(definition =>
    matchesAnchor(definition?.definition) && isGraphId(definition?.definition?.id));
  const ids = new Set([
    ...targets.map(item => item.id),
    ...definitionCandidates.map(item => item.definition.id),
  ]);
  const targetId = isGraphId(anchor?.id)
    ? anchor.id
    : ids.size === 1
      ? [...ids][0]
      : null;
  const targetDefinition = targets.find(item => item.id === targetId) ??
    definitionCandidates.find(item => item.definition.id === targetId)?.definition ??
    null;
  const ambiguityIssues = ids.size > 1 && !targetId ? ['ANCHOR_AMBIGUOUS'] : [];
  const graphAnchor = targetDefinition
    ? { ...targetDefinition, id: targetId }
    : anchor && typeof anchor === 'object'
      ? {
        ...anchor,
        id: targetId,
        filePath: anchorFile,
        startLine: anchorLine,
      }
      : targetId;
  const graph = targetId
    ? parseGraphRelations({ impactJson: value, anchor: graphAnchor, maxSymbols })
    : { relations: [], issues: ['ANCHOR_ID_MISSING'] };
  const relationById = new Map();
  for (const relation of graph.relations) {
    const related = relation.role === 'callee' ? relation.to : relation.from;
    if (related.id !== targetId) relationById.set(related.id, relation);
  }

  const related = [];
  const seen = new Set();
  const summaryIssues = new Set();
  const appendRelated = (node, id = node?.id ?? null) => {
    if (!node || !node.file || !node.name || node.line === null || id === targetId) return;
    const identity = summaryIdentity(node);
    const key = id === null ? `summary:${identity}` : `id:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const edge = id === null ? null : relationById.get(id);
    related.push(Object.freeze({
      id,
      file: node.file,
      symbol: node.name,
      kind: node.kind,
      line: node.line,
      relation: edge?.role ?? 'affected',
      confidence: edge?.confidence ?? null,
    }));
  };
  const definitionsForTarget = targetId
    ? value.definitions.filter(definition =>
      definition?.definition?.id === targetId ||
      (Array.isArray(definition?.roots) && definition.roots.includes(targetId)))
    : [];
  for (const definition of definitionsForTarget) {
    for (const item of Array.isArray(definition?.affected) ? definition.affected : []) {
      if (!item || !isGraphId(item.id) || item.id === targetId) continue;
      const node = graphNode(item);
      appendRelated(node);
      if (related.length >= maxSymbols) break;
    }
    if (related.length >= maxSymbols) break;
  }

  if (targetId && Array.isArray(value.affected)) {
    const summaryGroups = new Map();
    for (const item of value.affected) {
      if (item?.id !== undefined && item.id !== null) continue;
      const node = graphSummaryNode(item);
      if (!node) continue;
      const identity = summaryIdentity(node);
      let group = summaryGroups.get(identity);
      if (!group) {
        group = new Map();
        summaryGroups.set(identity, group);
      }
      group.set(node.kind ?? '', node);
    }

    const targetIdentity = targetDefinition
      ? summaryIdentity({
        file: targetDefinition.filePath,
        name: targetDefinition.name,
        line: targetDefinition.startLine,
      })
      : anchorFile && anchorLine !== null
        ? summaryIdentity({ file: anchorFile, name: anchorName, line: anchorLine })
        : null;
    for (const [identity, variants] of summaryGroups) {
      if (related.length >= maxSymbols) break;
      if (variants.size > 1) {
        summaryIssues.add('AFFECTED_SUMMARY_AMBIGUOUS');
        continue;
      }
      if (identity === targetIdentity) continue;
      const summary = variants.values().next().value;
      const matchingNodes = new Map();
      for (const definition of definitionsForTarget) {
        for (const item of Array.isArray(definition?.affected) ? definition.affected : []) {
          const node = graphNode(item);
          if (
            node &&
            summaryIdentity(node) === identity &&
            (summary.kind === null || node.kind === summary.kind)
          ) matchingNodes.set(node.id, node);
        }
      }
      if (matchingNodes.size > 1) {
        summaryIssues.add('AFFECTED_SUMMARY_AMBIGUOUS');
        continue;
      }
      if (matchingNodes.size === 1) {
        const [id, node] = matchingNodes.entries().next().value;
        appendRelated(node, id);
      } else {
        appendRelated(summary, null);
      }
      if (related.length >= maxSymbols) break;
    }
  }

  return Object.freeze({
    target: value.symbol,
    targetId,
    related: Object.freeze(related),
    relations: graph.relations,
    issues: Object.freeze([...new Set([
      ...ambiguityIssues,
      ...graph.issues,
      ...summaryIssues,
    ])].sort(compareText)),
  });
}

export function resolveChangedSymbols({ records, symbols } = {}) {
  if (!Array.isArray(records) || !Array.isArray(symbols)) {
    return Object.freeze({
      selected: Object.freeze([]),
      unresolved: Object.freeze([{ recordId: null, reason: 'INPUT_INVALID' }]),
    });
  }

  const selected = [];
  const unresolved = [];
  for (const record of records) {
    const recordId = typeof record?.id === 'string' ? record.id : null;
    if (!record || !recordId || !['base', 'head'].includes(record.side)) {
      unresolved.push(Object.freeze({ recordId, reason: 'RECORD_INVALID' }));
      continue;
    }
    const file = record.side === 'base'
      ? (record.oldPath ?? record.path)
      : (record.newPath ?? record.path);
    if (!SAFE_PATH(file)) {
      unresolved.push(Object.freeze({ recordId, reason: 'RECORD_PATH_INVALID' }));
      continue;
    }
    const changedLine = safeLine(record.line);
    if (changedLine === null) {
      unresolved.push(Object.freeze({ recordId, reason: 'NON_LINE_RECORD' }));
      continue;
    }
    let candidates = symbols.filter(symbol => {
      if (!symbol || symbol.side !== record.side || symbol.file !== file) return false;
      const startLine = safeLine(symbol.startLine);
      const endLine = safeLine(symbol.endLine);
      return startLine !== null && endLine !== null &&
        startLine <= changedLine && endLine >= changedLine;
    });
    if (candidates.length === 0) {
      unresolved.push(Object.freeze({ recordId, reason: 'NO_OVERLAPPING_SYMBOL' }));
      continue;
    }
    if (candidates.length > 1) {
      const distinctNames = new Set(candidates.map(candidate => candidate.name)).size === candidates.length;
      const uniquelyInnermost = distinctNames ? candidates.filter(candidate => {
        const startLine = safeLine(candidate.startLine);
        const endLine = safeLine(candidate.endLine);
        return candidates.every(other => {
          if (other === candidate) return true;
          const otherStart = safeLine(other.startLine);
          const otherEnd = safeLine(other.endLine);
          return otherStart <= startLine && otherEnd >= endLine &&
            (otherStart < startLine || otherEnd > endLine);
        });
      }) : [];
      if (uniquelyInnermost.length === 1) candidates = uniquelyInnermost;
    }
    const ids = candidates.map(candidate => candidate.id);
    if (
      candidates.length > 1 &&
      (ids.some(id => !isGraphId(id)) || new Set(ids).size !== candidates.length)
    ) {
      unresolved.push(Object.freeze({ recordId, reason: 'AMBIGUOUS_SYMBOL_RANGE' }));
      continue;
    }
    for (const symbol of candidates) {
      selected.push(Object.freeze({
        recordId,
        symbolId: isGraphId(symbol.id) ? symbol.id : null,
        side: symbol.side,
        file: symbol.file,
        name: symbol.name,
        qualifiedName: symbol.qualifiedName ?? null,
        kind: symbol.kind ?? null,
        startLine: symbol.startLine,
        endLine: symbol.endLine,
      }));
    }
  }

  unresolved.sort((left, right) =>
    String(left.recordId).localeCompare(String(right.recordId)) ||
    left.reason.localeCompare(right.reason));
  return Object.freeze({
    selected: Object.freeze(selected),
    unresolved: Object.freeze(unresolved),
  });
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
        if (!related || !SAFE_PATH(related.file)) continue;
        if (related.kind === 'file') {
          if (!safeSummaryPath(related.file)) continue;
          lines.push(`${impact.target} ${related.relation} file ${related.file}`);
          if (lines.length >= MAX_SYMBOLS) break;
          continue;
        }
        if (!SAFE_SYMBOL.test(related.symbol ?? '')) continue;
        lines.push(`${impact.target} ${related.relation} ${related.file}:${related.symbol}:${safeLine(related.line) ?? 0}`);
        if (lines.length >= MAX_SYMBOLS) break;
      }
      if (lines.length >= MAX_SYMBOLS) break;
    }
  }
  let content = lines.join('\n').slice(0, limit);
  return `${open}${content}${close}`;
}
