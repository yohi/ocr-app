const PROVIDER = 'codegraph';
const PROVIDER_VERSION = '1.6.7';
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const BLOB_ID_PATTERN = /^[0-9a-f]{40}$/i;
const SAFE_SYMBOL = /^[A-Za-z0-9_$#.-]{1,128}$/;
const SAFE_QUALIFIED_NAME = /^[A-Za-z0-9_$#.:<>-]{1,512}$/;
const SAFE_KIND = /^[A-Za-z0-9_$#.-]{1,64}$/;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_LINE = 10_000_000;
const KINDS = new Set(['symbol', 'relation', 'source', 'test']);
const ROLES = new Set(['changed', 'related', 'test']);
const CERTAINTIES = new Set(['observed', 'inferred', 'unknown']);
const RELATION_DIRECTIONS = new Set(['incoming', 'outgoing', 'undirected', 'unknown']);
const RESERVED_SEGMENTS = new Set([
  '.git', '.codegraph', '.opencodereview', '.agents', '.claude', '.cursor', '.opencode',
  '.ssh', '.aws', '.kube', '.gnupg', '.terraform',
]);
const GENERATED_SEGMENTS = new Set([
  'generated', '__generated__', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.output', 'target', 'node_modules', '.cache',
]);
const INSTRUCTION_FILES = new Set([
  'agents.md', 'claude.md', 'gemini.md', 'copilot-instructions.md', '.cursorrules',
]);

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function isSafePath(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[a-z]:/i.test(value) ||
    value.includes('\\')
  ) return false;
  return value.split('/').every(segment =>
    segment.length > 0 && segment !== '.' && segment !== '..');
}

function pathPolicyIssue(value) {
  const lower = value.toLowerCase();
  const segments = lower.split('/');
  const file = segments.at(-1) ?? '';
  if (segments.some(segment =>
    RESERVED_SEGMENTS.has(segment) ||
    segment.startsWith('.env') ||
    /(^|[-_.])(secret|credentials?|token)([-_.]|$)/.test(segment)) ||
    INSTRUCTION_FILES.has(file) ||
    ['.npmrc', '.netrc', 'id_rsa', 'id_ed25519', 'known_hosts'].includes(file) ||
    /\.(?:pem|key|p12|pfx|keystore|tfstate)(?:\.|$)/.test(file)) {
    return 'EVIDENCE_PATH_PROTECTED';
  }
  if (segments.some(segment => GENERATED_SEGMENTS.has(segment))) {
    return 'EVIDENCE_PATH_EXCLUDED';
  }
  return null;
}

function isSafeText(value, max = 256) {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function isSafeSymbolName(value) {
  return typeof value === 'string' && SAFE_SYMBOL.test(value);
}

function validLine(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_LINE;
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function normalizeSnapshotIdentity(snapshot, snapshots) {
  if (!snapshot || !['base', 'head'].includes(snapshot.side)) {
    fail('EVIDENCE_SNAPSHOT_MISMATCH');
  }
  const expectedSha = snapshot.side === 'base' ? snapshots.mergeBaseSha : snapshots.headSha;
  if (
    !SHA_PATTERN.test(snapshot.commitSha ?? '') ||
    snapshot.commitSha.toLowerCase() !== expectedSha
  ) fail('EVIDENCE_SNAPSHOT_MISMATCH');
  return { side: snapshot.side, commitSha: expectedSha };
}

function normalizeNode(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('EVIDENCE_RELATION_INVALID');
  }
  const path = value.path;
  if (!isSafePath(path)) fail('EVIDENCE_PATH_INVALID');
  const pathIssue = pathPolicyIssue(path);
  if (pathIssue) fail(pathIssue);
  const kind = value.kind;
  const validName = isSafeSymbolName(value.name) ||
    (kind === 'file' && (value.name === path || isSafePath(value.name)));
  if (
    !validName ||
    typeof kind !== 'string' ||
    !SAFE_KIND.test(kind) ||
    !validLine(value.startLine) ||
    !validLine(value.endLine) ||
    value.endLine < value.startLine ||
    (value.id !== undefined && value.id !== null && !isSafeText(value.id, 256))
  ) fail('EVIDENCE_RELATION_INVALID');
  return {
    ...(value.id === undefined || value.id === null ? {} : { id: value.id }),
    path,
    name: value.name,
    kind: value.kind,
    startLine: value.startLine,
    endLine: value.endLine,
  };
}

function normalizeRelation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('EVIDENCE_RELATION_INVALID');
  }
  if (
    typeof value.kind !== 'string' ||
    !SAFE_KIND.test(value.kind) ||
    !RELATION_DIRECTIONS.has(value.direction) ||
    !(value.depth === null ||
      (Number.isSafeInteger(value.depth) && value.depth >= 0 && value.depth <= 20)) ||
    !(value.confidence === null ||
      (typeof value.confidence === 'number' && Number.isFinite(value.confidence) &&
        value.confidence >= 0 && value.confidence <= 1))
  ) fail('EVIDENCE_RELATION_INVALID');
  return {
    kind: value.kind,
    from: normalizeNode(value.from),
    to: normalizeNode(value.to),
    direction: value.direction,
    depth: value.depth,
    confidence: value.confidence,
  };
}

function normalizeRecord(record, snapshots) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    fail('EVIDENCE_RECORD_INVALID');
  }
  if (!KINDS.has(record.kind)) fail('EVIDENCE_KIND_INVALID');
  const snapshot = normalizeSnapshotIdentity(record.snapshot, snapshots);
  const location = record.location;
  if (!location || typeof location !== 'object' || Array.isArray(location)) {
    fail('EVIDENCE_LOCATION_INVALID');
  }
  if (!isSafePath(location.path)) fail('EVIDENCE_PATH_INVALID');
  const pathIssue = pathPolicyIssue(location.path);
  if (pathIssue) fail(pathIssue);
  if (
    !validLine(location.startLine) ||
    !validLine(location.endLine) ||
    location.endLine < location.startLine
  ) fail('EVIDENCE_LOCATION_INVALID');

  if (!ROLES.has(record.role)) fail('EVIDENCE_ROLE_INVALID');
  if (!CERTAINTIES.has(record.certainty)) fail('EVIDENCE_CERTAINTY_INVALID');
  if (!Array.isArray(record.relations)) fail('EVIDENCE_RELATION_INVALID');

  const symbolInput = record.symbol;
  const symbol = {};
  if (symbolInput !== undefined && symbolInput !== null) {
    if (typeof symbolInput !== 'object' || Array.isArray(symbolInput)) {
      fail('EVIDENCE_SYMBOL_INVALID');
    }
    for (const key of ['name', 'qualifiedName', 'kind', 'id']) {
      const value = symbolInput[key];
      if (value === undefined || value === null) continue;
      const valid = key === 'name'
        ? isSafeSymbolName(value)
        : key === 'qualifiedName'
          ? typeof value === 'string' && SAFE_QUALIFIED_NAME.test(value)
          : key === 'kind'
            ? typeof value === 'string' && SAFE_KIND.test(value)
            : isSafeText(value, 256);
      if (!valid) fail('EVIDENCE_SYMBOL_INVALID');
      symbol[key] = value;
    }
  }

  let source = null;
  if (record.source !== undefined && record.source !== null) {
    if (
      typeof record.source !== 'object' ||
      Array.isArray(record.source) ||
      !['100644', '100755'].includes(record.source.mode) ||
      !BLOB_ID_PATTERN.test(record.source.blobId ?? '')
    ) fail('EVIDENCE_SOURCE_PROVENANCE_INVALID');
    source = {
      mode: record.source.mode,
      blobId: record.source.blobId.toLowerCase(),
    };
  } else if (record.kind === 'source') {
    fail('EVIDENCE_SOURCE_PROVENANCE_INVALID');
  }

  const relations = record.relations.map(normalizeRelation);
  return {
    provider: PROVIDER,
    providerVersion: PROVIDER_VERSION,
    snapshot,
    kind: record.kind,
    location: {
      path: location.path,
      startLine: location.startLine,
      endLine: location.endLine,
    },
    symbol,
    role: record.role,
    relations,
    certainty: record.certainty,
    source,
  };
}

function normalizeSnapshots(snapshots) {
  if (
    !snapshots ||
    !SHA_PATTERN.test(snapshots.baseTipSha ?? '') ||
    !SHA_PATTERN.test(snapshots.mergeBaseSha ?? '') ||
    !SHA_PATTERN.test(snapshots.headSha ?? '')
  ) fail('EVIDENCE_SNAPSHOT_IDENTITY_INVALID');
  return {
    baseTipSha: snapshots.baseTipSha.toLowerCase(),
    mergeBaseSha: snapshots.mergeBaseSha.toLowerCase(),
    headSha: snapshots.headSha.toLowerCase(),
  };
}

export function normalizeEvidence({ records, snapshots: rawSnapshots } = {}) {
  const evidence = [];
  const issues = new Set();
  let snapshots;
  try {
    snapshots = normalizeSnapshots(rawSnapshots);
  } catch (error) {
    return deepFreeze({
      evidence,
      issues: [error.code ?? 'EVIDENCE_SNAPSHOT_IDENTITY_INVALID'],
    });
  }
  if (!Array.isArray(records)) {
    return deepFreeze({ evidence, issues: ['EVIDENCE_RECORDS_INVALID'] });
  }
  for (const record of records) {
    try {
      evidence.push(normalizeRecord(record, snapshots));
    } catch (error) {
      issues.add(error.code ?? 'EVIDENCE_RECORD_INVALID');
    }
  }
  return deepFreeze({ evidence, issues: [...issues].sort(compareText) });
}

export function authorizeSource() {
  return Object.freeze({
    allowed: false,
    reason: 'ADDITIONAL_EGRESS_NOT_APPROVED',
  });
}

function deniedResult(reason) {
  return deepFreeze({ source: null, reason });
}

export async function selectAuthorizedSource({
  evidence,
  snapshots: rawSnapshots,
  selection,
  readBlob,
  authorizeSource: authorize = authorizeSource,
  repoIdentity = null,
  destination = null,
  modelId = null,
  effect = 'additional-source-egress',
} = {}) {
  let snapshots;
  try {
    snapshots = normalizeSnapshots(rawSnapshots);
  } catch {
    return deniedResult('SOURCE_SNAPSHOT_IDENTITY_INVALID');
  }
  if (!Array.isArray(evidence)) return deniedResult('SOURCE_EVIDENCE_INVALID');
  const normalized = normalizeEvidence({ records: evidence, snapshots });
  if (normalized.issues.length > 0) return deniedResult('SOURCE_EVIDENCE_INVALID');
  const sourceEvidence = normalized.evidence.find(item => item.kind === 'source');
  if (!sourceEvidence) return deniedResult('SOURCE_EVIDENCE_NOT_FOUND');

  const path = sourceEvidence.location.path;
  if (
    !selection ||
    selection.complete !== true ||
    !Array.isArray(selection.reviewableFiles) ||
    !Array.isArray(selection.excludedFiles)
  ) return deniedResult('SOURCE_SELECTION_NOT_VERIFIED');
  if (selection.excludedFiles.some(file => file?.path === path)) {
    return deniedResult('SOURCE_PATH_EXCLUDED');
  }
  if (!selection.reviewableFiles.some(file => file?.path === path)) {
    return deniedResult('SOURCE_PATH_NOT_REVIEWABLE');
  }
  if (typeof readBlob !== 'function' || typeof authorize !== 'function') {
    return deniedResult('SOURCE_ADAPTER_UNAVAILABLE');
  }

  let authorization;
  try {
    authorization = await authorize({
      repoIdentity,
      snapshots,
      side: sourceEvidence.snapshot.side,
      commitSha: sourceEvidence.snapshot.commitSha,
      path,
      range: {
        startLine: sourceEvidence.location.startLine,
        endLine: sourceEvidence.location.endLine,
      },
      destination,
      modelId,
      effect,
    });
  } catch {
    return deniedResult('SOURCE_AUTHORIZATION_FAILED');
  }
  if (authorization?.allowed !== true) {
    return deniedResult(
      authorization?.reason === 'ADDITIONAL_EGRESS_NOT_APPROVED'
        ? authorization.reason
        : 'SOURCE_AUTHORIZATION_DENIED',
    );
  }

  let blob;
  try {
    blob = await readBlob({
      side: sourceEvidence.snapshot.side,
      commitSha: sourceEvidence.snapshot.commitSha,
      path,
    });
  } catch {
    return deniedResult('SOURCE_BLOB_UNAVAILABLE');
  }
  if (!blob || !['100644', '100755'].includes(blob.mode)) {
    return deniedResult('SOURCE_BLOB_MODE_INVALID');
  }
  if (blob.mode !== sourceEvidence.source.mode) {
    return deniedResult('SOURCE_BLOB_MODE_MISMATCH');
  }
  if (
    !BLOB_ID_PATTERN.test(blob.objectId ?? '') ||
    blob.objectId.toLowerCase() !== sourceEvidence.source.blobId
  ) return deniedResult('SOURCE_BLOB_ID_MISMATCH');
  if (!(blob.bytes instanceof Uint8Array)) return deniedResult('SOURCE_BLOB_INVALID');
  if (blob.bytes.byteLength > MAX_SOURCE_BYTES) {
    return deniedResult('SOURCE_BLOB_TOO_LARGE');
  }

  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(blob.bytes);
  } catch {
    return deniedResult('SOURCE_UTF8_INVALID');
  }
  const { startLine, endLine } = sourceEvidence.location;
  const lines = content === '' ? [] : content.split(/\r\n|\n/);
  if (content !== '' && /(?:\r\n|\n)$/.test(content)) lines.pop();
  if (endLine > lines.length) return deniedResult('SOURCE_RANGE_INVALID');

  return deepFreeze({
    source: {
      side: sourceEvidence.snapshot.side,
      commitSha: sourceEvidence.snapshot.commitSha,
      path,
      range: { startLine, endLine },
      mode: blob.mode,
      blobId: blob.objectId.toLowerCase(),
      content: lines.slice(startLine - 1, endLine).join('\n'),
    },
    reason: null,
  });
}

const syntheticSnapshot = {
  side: 'head',
  commitSha: 'f'.repeat(40),
};

export const OFFLINE_SYNTHETIC_EVIDENCE = deepFreeze([{
  provider: 'synthetic',
  providerVersion: '1',
  snapshot: syntheticSnapshot,
  kind: 'symbol',
  location: {
    path: 'src/mock-handler.js',
    startLine: 3,
    endLine: 7,
  },
  symbol: {
    name: 'mockHandler',
    qualifiedName: 'MockService.mockHandler',
    kind: 'function',
    id: 'synthetic:mock-handler',
  },
  role: 'changed',
  relations: [{
    kind: 'calls',
    from: {
      id: 'synthetic:mock-handler',
      path: 'src/mock-handler.js',
      name: 'mockHandler',
      kind: 'function',
      startLine: 3,
      endLine: 7,
    },
    to: {
      id: 'synthetic:mock-helper',
      path: 'src/mock-helper.js',
      name: 'mockHelper',
      kind: 'function',
      startLine: 2,
      endLine: 4,
    },
    direction: 'outgoing',
    depth: 1,
    confidence: 0.9,
  }],
  certainty: 'observed',
  source: {
    mode: '100644',
    blobId: 'e'.repeat(40),
  },
}]);

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value).sort(compareText).map(key =>
      `${JSON.stringify(key)}:${stableJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function makeDeniedEvidence(item, reason) {
  const kind = KINDS.has(item?.kind) ? item.kind : 'unknown';
  return { kind, reason };
}

function containsSymbolToken(content, name) {
  return typeof content === 'string' &&
    content.split(/[^A-Za-z0-9_$#.-]+/).includes(name);
}

// Distinguishes *verified* security-boundary violations (identity, scope,
// snapshot SHA or change-record overlap) from safe non-adoptable evidence
// (the parse succeeded, every required safety property checked out, and only
// the positive token-binding proof is missing). Anything that cannot be
// attributed to a validated non-symbol projection kind stays fail-closed.
// Per the Phase A contract, only evidence whose necessary conditions are all
// verified (authenticated identity, scope, snapshot SHA, canonical record
// overlap) may be classified NOT_ADOPTABLE when the positive binding proof is
// missing; verified violations or claims impossible by construction in the
// trusted builder flow (e.g. a range that overlaps no canonical change record
// at all) stay security failures. Non-symbol kinds are regular analysis output
// outside the symbol-only model projection: they are dropped as not adoptable
// without a security finding, but only when their minimal shape is intact.
function classifyDeniedItemDisposition(item, dependencies) {
  if (
    item?.kind === 'relation' &&
    Array.isArray(item.relations) &&
    item.relations.length > 0 &&
    item.location &&
    item.symbol?.name
  ) return 'NOT_ADOPTABLE';
  if (!isNormalizedSymbol(item)) return 'SECURITY_FAILURE';
  const { mismatch } = matchesLegacySymbolDetail(item, dependencies);
  if (mismatch === 'token_binding_missing') return 'NOT_ADOPTABLE';
  // scope, snapshot_sha, no_records_in_range and anything unknown stay
  // fail-closed: they cannot be converted into safe non-adoption.
  return 'SECURITY_FAILURE';
}

function matchesLegacySymbol(item, dependencies) {
  return matchesLegacySymbolDetail(item, dependencies).authorized;
}

function canonicalEvidencePath(item, changeRecords) {
  if (item?.snapshot?.side !== 'base') return item?.location?.path;
  return changeRecords?.find(record =>
    record?.side === 'base' &&
    (record.oldPath === item.location.path || record.path === item.location.path),
  )?.path ?? item.location.path;
}

function matchesLegacySymbolDetail(item, {
  legacyScope,
  verifiedSelection,
  changeRecords,
  snapshots,
} = {}) {
  const authorizationPath = canonicalEvidencePath(item, changeRecords);
  if (
    !Array.isArray(changeRecords) ||
    verifiedSelection?.complete !== true ||
    !Array.isArray(verifiedSelection.reviewableFiles) ||
    !Array.isArray(verifiedSelection.excludedFiles) ||
    !verifiedSelection.reviewableFiles.some(file => file?.path === authorizationPath) ||
    verifiedSelection.excludedFiles.some(file => file?.path === authorizationPath) ||
    !Array.isArray(legacyScope?.reviewable_files) ||
    !Array.isArray(legacyScope?.excluded_files) ||
    !legacyScope.reviewable_files.some(file => file?.path === authorizationPath) ||
    legacyScope.excluded_files.some(file => file?.path === authorizationPath)
  ) return { authorized: false, mismatch: 'scope' };
  const expectedSha = item.snapshot.side === 'head'
    ? snapshots?.headSha
    : snapshots?.mergeBaseSha;
  if (item.snapshot.commitSha.toLowerCase() !== String(expectedSha ?? '').toLowerCase()) {
    return { authorized: false, mismatch: 'snapshot_sha' };
  }

  // Symbol identity and range are verified independently of the CodeGraph
  // analysis boundary against the authoritative canonical change records:
  // at least one add/delete record on the matching side and path must fall
  // inside the claimed range and its changed-line content must contain the
  // symbol name as a standalone token. Legacy production contexts carry no
  // symbols inventory, so no separately supplied symbols list may widen this
  // authorization.
  const recordsInRange = changeRecords.filter(record =>
    record &&
    record.side === item.snapshot.side &&
    record.path === authorizationPath &&
    ['add', 'delete'].includes(record.kind) &&
    Number.isSafeInteger(record.line) &&
    record.line >= item.location.startLine &&
    record.line <= item.location.endLine);
  if (recordsInRange.length === 0) return { authorized: false, mismatch: 'no_records_in_range' };
  if (!recordsInRange.some(record => containsSymbolToken(record.content, item.symbol.name))) {
    return { authorized: false, mismatch: 'token_binding_missing' };
  }
  return { authorized: true, mismatch: null };
}

function isNormalizedSymbol(item) {
  if (
    item?.provider !== PROVIDER ||
    item.providerVersion !== PROVIDER_VERSION ||
    item.kind !== 'symbol' ||
    !item.snapshot ||
    !['base', 'head'].includes(item.snapshot.side) ||
    !SHA_PATTERN.test(item.snapshot.commitSha ?? '') ||
    !item.location ||
    !isSafePath(item.location.path) ||
    pathPolicyIssue(item.location.path) ||
    !validLine(item.location.startLine) ||
    !validLine(item.location.endLine) ||
    item.location.endLine < item.location.startLine ||
    !item.symbol ||
    !isSafeSymbolName(item.symbol.name) ||
    !ROLES.has(item.role) ||
    !CERTAINTIES.has(item.certainty) ||
    !Array.isArray(item.relations) ||
    item.relations.length !== 0
  ) return false;
  if (item.source !== null && item.source !== undefined) {
    return ['100644', '100755'].includes(item.source.mode) &&
      BLOB_ID_PATTERN.test(item.source.blobId ?? '');
  }
  return true;
}

export function projectAuthorizedEvidence({
  evidence,
  legacyScope,
  verifiedSelection,
  changeRecords,
  snapshots,
  mode,
} = {}) {
  const items = Array.isArray(evidence) ? evidence : [];
  if (mode === 'offline') {
    let matches = false;
    try {
      matches = stableJson(items) === stableJson(OFFLINE_SYNTHETIC_EVIDENCE);
    } catch {
      matches = false;
    }
    if (matches) {
      return deepFreeze({
        evidence: OFFLINE_SYNTHETIC_EVIDENCE,
        denied: [],
        dispositions: items.map(() => 'AUTHORIZED'),
      });
    }
    return deepFreeze({
      evidence: [],
      denied: items.map(item =>
        makeDeniedEvidence(item, 'OFFLINE_SYNTHETIC_FIXTURE_REQUIRED')),
      // The offline egress contract accepts only the module-fixed synthetic
      // fixture; a mismatch binds the pipeline to a verified fixture violation.
      dispositions: items.map(() => 'SECURITY_FAILURE'),
    });
  }

  if (mode !== 'real') {
    return deepFreeze({
      evidence: [],
      denied: items.map(item => makeDeniedEvidence(item, 'EVIDENCE_MODE_INVALID')),
      // An unresolvable projection mode is a verified integrity violation.
      dispositions: items.map(() => 'SECURITY_FAILURE'),
    });
  }

  const projected = [];
  const denied = [];
  const dispositions = [];
  const classificationDeps = {
    legacyScope,
    verifiedSelection,
    changeRecords,
    snapshots,
  };
  for (const item of items) {
    if (
      isNormalizedSymbol(item) &&
      matchesLegacySymbol(item, classificationDeps)
    ) {
      projected.push({
        kind: 'symbol',
        location: {
          path: canonicalEvidencePath(item, changeRecords),
          startLine: item.location.startLine,
          endLine: item.location.endLine,
        },
        symbol: { name: item.symbol.name },
        role: item.role,
        certainty: item.certainty,
      });
      dispositions.push('AUTHORIZED');
      continue;
    }
    denied.push(makeDeniedEvidence(item, 'ADDITIONAL_EGRESS_NOT_APPROVED'));
    dispositions.push(classifyDeniedItemDisposition(item, classificationDeps));
  }
  return deepFreeze({ evidence: projected, denied, dispositions });
}
