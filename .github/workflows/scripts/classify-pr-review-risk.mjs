const CLASSES = new Set(['allowlisted_docs_only', 'allowlisted_low_risk_code', 'high_risk_metadata', 'unclassified_code', 'unclassified_other', 'incomplete']);
const CODE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|py|sql|sh)$/i;
const HIGH_RISK_TOKENS = new Set([
  'security', 'identity', 'auth', 'authentication', 'authorization', 'iam', 'secret', 'secrets',
  'credential', 'credentials', 'token', 'crypto', 'permission', 'permissions', 'policy', 'policies',
  'migration', 'migrations', 'payment', 'payments', 'deploy', 'deployment', 'workflow', 'workflows',
]);
const TEST_DIR = /(?:^|\/)(?:test|tests|spec|specs|__tests__)(?:\/|$)/i;
const FIXTURE_GENERATED_DIR = /(?:^|\/)(?:fixtures|__fixtures__|generated|__generated__)(?:\/|$)/i;
const TEST_SPEC_BASENAME = /(?:^|[._-])(?:test|tests|spec|specs)(?=[._-]|$)/i;
const RULE_KEYS = ['repository', 'code_paths', 'test_paths'];
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// "Small" bounds the production code only; companion tests and documents are
// still limited by the total change size.
const MAX_FAST_CODE_LINES = 100;


function validPolicy(policy) {
  if (!policy || typeof policy !== 'object' || !Array.isArray(policy.allow_paths) || !Array.isArray(policy.deny_paths)) throw new Error('Trusted risk policy is invalid');
  if (policy.fast_code_allow_paths !== undefined && !Array.isArray(policy.fast_code_allow_paths)) throw new Error('Trusted risk policy is invalid');
  const fastPaths = policy.fast_code_allow_paths ?? [];
  const seen = new Set();
  for (const pattern of [...policy.allow_paths, ...policy.deny_paths, ...fastPaths]) {
    if (typeof pattern !== 'string' || pattern.length > 256) throw new Error('Trusted path rule is invalid');
    try { new RegExp(pattern); } catch { throw new Error('Trusted path rule is invalid'); }
  }
  for (const pattern of fastPaths) {
    if (seen.has(pattern)) throw new Error('Trusted path rule is invalid');
    seen.add(pattern);
  }
  validRepositoryRules(policy.fast_repository_rules);
}

// Repository rules must name one repository and mark every pattern with ^ and $. Those
// markers do not anchor each alternation branch, so matching goes through matchesWholePath.
function validRepositoryRules(rules) {
  if (rules === undefined) return;
  const invalid = () => { throw new Error('Trusted risk policy is invalid'); };
  if (!Array.isArray(rules)) invalid();
  const repositories = new Set();
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || Object.keys(rule).length !== RULE_KEYS.length ||
        !RULE_KEYS.every(key => Object.hasOwn(rule, key)) || typeof rule.repository !== 'string' ||
        !REPOSITORY.test(rule.repository) || repositories.has(rule.repository) ||
        !Array.isArray(rule.code_paths) || rule.code_paths.length === 0 || !Array.isArray(rule.test_paths)) invalid();
    repositories.add(rule.repository);
    for (const pattern of [...rule.code_paths, ...rule.test_paths]) {
      if (typeof pattern !== 'string' || pattern.length > 256 || !pattern.startsWith('^') || !pattern.endsWith('$')) invalid();
      try { new RegExp(pattern); } catch { invalid(); }
    }
  }
}

function pathsMatch(paths, rules) {
  return paths.some(path => rules.some(rule => new RegExp(rule).test(path)));
}

// Used by repository rules only. The wrapper cannot be escaped: every pattern already
// compiled on its own, so its groups are balanced.
function matchesWholePath(path, patterns) {
  return patterns.some(pattern => new RegExp(`^(?:${pattern})$`).test(path));
}

function isValidRecord(file) {
  return Boolean(file && typeof file === 'object' && typeof file.path === 'string' && file.path &&
    typeof file.status === 'string' && typeof file.oldMode === 'string' && typeof file.mode === 'string');
}

function isCodeFile(file) {
  return CODE_EXTENSIONS.test(file.path) || (typeof file.oldPath === 'string' && CODE_EXTENSIONS.test(file.oldPath));
}

function isKnownStatus(status) {
  return ['added', 'modified', 'deleted', 'renamed', 'copied', 'type_changed'].includes(status);
}

function isNormalTextChange(file) {
  const normalOldMode = file.status === 'added' ? file.oldMode === '000000' : file.oldMode === file.mode;
  return ['added', 'modified'].includes(file.status) && file.mode === '100644' &&
    normalOldMode && file.binary === false &&
    file.additions !== null && file.deletions !== null && file.oldPath === undefined;
}

function collectFileSummary(files) {
  const paths = [];
  let validRecords = files.length > 0;
  let code = false;
  let allCode = files.length > 0;
  let known = true;
  let normalText = true;
  for (const file of files) {
    if (!isValidRecord(file)) { validRecords = false; known = false; continue; }
    paths.push(file.path);
    if (typeof file.oldPath === 'string') paths.push(file.oldPath);
    else if (file.oldPath !== undefined) { validRecords = false; known = false; }
    const fileIsCode = isCodeFile(file);
    code ||= fileIsCode;
    allCode &&= fileIsCode;
    known &&= isKnownStatus(file.status);
    normalText &&= isNormalTextChange(file);
  }
  const unsafeMode = files.some(file => file && typeof file === 'object' && typeof file.mode === 'string' && typeof file.oldMode === 'string' && (file.mode === '100755' || file.oldMode === '100755' || (file.status !== 'added' && file.oldMode !== file.mode)));
  return { paths, validRecords, code, allCode, known, normalText, unsafeMode };
}

function isIncomplete(features, files, validRecords) {
  const validCount = value => Number.isSafeInteger(value) && value >= 0;
  return features.features_incomplete !== false || !validRecords ||
    !validCount(features.all_changed_file_count) || features.all_changed_file_count !== files.length ||
    !validCount(features.reviewable_file_count) || !validCount(features.excluded_file_count) ||
    !validCount(features.additions) || !validCount(features.deletions) ||
    typeof features.test_files_changed !== 'boolean' ||
    typeof features.review_scope_gap !== 'boolean' || !Array.isArray(features.ocr_reviewable_paths);
}
function isTestPath(path) {
  return TEST_DIR.test(path) || TEST_SPEC_BASENAME.test(path.split('/').pop());
}

function isTestOrGeneratedPath(path) {
  if (typeof path !== 'string') return false;
  return isTestPath(path) || FIXTURE_GENERATED_DIR.test(path);
}

function isTestOrGeneratedFile(file) {
  return Boolean(file && typeof file === 'object' &&
    [file.path, file.oldPath].some(isTestOrGeneratedPath));
}

function isNonOverridableTestOrGenerated(features) {
  return features.test_files_changed === true ||
    (Array.isArray(features.all_changed_files) && features.all_changed_files.some(isTestOrGeneratedFile));
}

function isNonOverridableCiOrGitHubPath(features, paths) {
  return (Array.isArray(features.change_areas) && features.change_areas.includes('ci')) ||
    paths.some(path => /(?:^|[\\/])\.github(?:[\\/]|$)/i.test(path));
}

function hasHighRiskToken(path) {
  return path.split(/[\\/._-]+/).some(token => HIGH_RISK_TOKENS.has(token.toLowerCase()));
}

function allPathsMatchAllowlist(paths, allowlist) {
  return Array.isArray(allowlist) && allowlist.length > 0 && paths.every(path => pathsMatch([path], allowlist));
}


// A repository rule admits narrowly listed code together with its listed
// regression tests and already-allowlisted documents. Every file must be in the
// OCR review scope; anything else keeps the change out of the fast path.
function matchesRepositoryRule(features, { paths, known, normalText }, rule, trustedRiskPolicy) {
  if (!rule || !known || !normalText) return false;
  if (features.security_signal !== 'metadata_not_observed' || features.migration_signal !== 'metadata_not_observed' ||
      features.review_scope_gap !== false || features.excluded_file_count !== 0 ||
      features.reviewable_file_count !== features.all_changed_file_count ||
      features.all_changed_file_count < 1 || features.all_changed_file_count > 5 ||
      !['small', 'medium'].includes(features.change_size) ||
      isNonOverridableCiOrGitHubPath(features, paths) || paths.some(path => FIXTURE_GENERATED_DIR.test(path))) return false;
  let codeLines = 0;
  let codeFiles = 0;
  let testFiles = 0;
  for (const file of features.all_changed_files) {
    if (isTestPath(file.path)) {
      if (!matchesWholePath(file.path, rule.test_paths)) return false;
      testFiles++;
    } else if (isCodeFile(file)) {
      if (!matchesWholePath(file.path, rule.code_paths)) return false;
      codeFiles++;
      codeLines += file.additions + file.deletions;
    } else if (!pathsMatch([file.path], trustedRiskPolicy.allow_paths) || pathsMatch([file.path], trustedRiskPolicy.deny_paths)) {
      return false;
    }
  }
  // A reported test change that cannot be attributed to a listed file is unsafe.
  if (features.test_files_changed !== false && testFiles === 0) return false;
  return codeFiles > 0 && codeLines < MAX_FAST_CODE_LINES;
}

function decideStatus(features, summary, incomplete, trustedRiskPolicy, repositoryRule) {
  const { paths, code, allCode, known, normalText, unsafeMode } = summary;
  const signalsKnown = ['metadata_positive', 'metadata_not_observed', 'unassessable'].includes(features.security_signal) && ['metadata_positive', 'metadata_not_observed', 'unassessable'].includes(features.migration_signal);
  let classification_status;
  if (incomplete) classification_status = 'incomplete';
  else if (!signalsKnown) classification_status = 'unclassified_other';
  else if (features.security_signal === 'metadata_positive' || features.migration_signal === 'metadata_positive' || paths.some(hasHighRiskToken)) classification_status = 'high_risk_metadata';
  else if (unsafeMode) classification_status = 'unclassified_other';
  else if (code) {
    if (allCode && known && !isNonOverridableTestOrGenerated(features) && !isNonOverridableCiOrGitHubPath(features, paths) && normalText && features.change_size === 'small' &&
        features.all_changed_file_count >= 1 && features.all_changed_file_count <= 5 &&
        features.reviewable_file_count === features.all_changed_file_count && features.excluded_file_count === 0 &&
        features.security_signal === 'metadata_not_observed' && features.migration_signal === 'metadata_not_observed' &&
        features.features_incomplete === false && features.review_scope_gap === false &&
        allPathsMatchAllowlist(paths, trustedRiskPolicy.fast_code_allow_paths)) {
      classification_status = 'allowlisted_low_risk_code';
    } else if (matchesRepositoryRule(features, summary, repositoryRule, trustedRiskPolicy)) {
      classification_status = 'allowlisted_low_risk_code';
    } else {
      classification_status = 'unclassified_code';
    }
  }
  else if (!known || paths.some(path => !pathsMatch([path], trustedRiskPolicy.allow_paths)) || pathsMatch(paths, trustedRiskPolicy.deny_paths)) classification_status = 'unclassified_other';
  else if (normalText && features.security_signal === 'metadata_not_observed' && features.migration_signal === 'metadata_not_observed' && features.features_incomplete === false && features.review_scope_gap === false) classification_status = 'allowlisted_docs_only';
  else classification_status = 'unclassified_other';
  if (!CLASSES.has(classification_status)) throw new Error('Risk classification failed');
  return classification_status;
}

export function classifyPRRisk(features, trustedRiskPolicy, { repository } = {}) {
  validPolicy(trustedRiskPolicy);
  if (!features || typeof features !== 'object') throw new Error('Features must be an object');
  const files = features.all_changed_files;
  if (!Array.isArray(files)) return { ...features, classification_status: 'incomplete', risk_floor: 'deep' };
  const summary = collectFileSummary(files);
  const incomplete = isIncomplete(features, files, summary.validRecords);
  const repositoryRule = trustedRiskPolicy.fast_repository_rules?.find(rule => rule.repository === repository);
  const classification_status = decideStatus(features, summary, incomplete, trustedRiskPolicy, repositoryRule);
  return { ...features, classification_status, risk_floor: (classification_status === 'allowlisted_docs_only' || classification_status === 'allowlisted_low_risk_code') ? 'fast' : 'deep' };
}
