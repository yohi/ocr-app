// Issue #176: representative routing cases against the checked-in policy, quota pools
// and pinned certification evidence. No model or network call is made.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runHost } from './antigravity-host.mjs';
import { classifyPRRisk } from './classify-pr-review-risk.mjs';
import { extractPRFeatures } from './extract-pr-review-features.mjs';
import { createRoutingDecisionRecord, finalizeRoutingAudit } from './ocr-routing-audit.mjs';
import { serializeSelectedReviewRoute } from './prepare-review-routing.mjs';
import { findCatalogAlignmentIssues } from './review-model-catalog-metadata.mjs';
import { createQuotaPoolState } from './review-quota-pools.mjs';
import { validateRoutingAttempts } from './routing-attempts.mjs';
import { selectReviewRoute } from './select-review-model.mjs';

const readConfig = name => readFileSync(new URL('../config/' + name, import.meta.url));
const json = url => JSON.parse(readFileSync(new URL(url, import.meta.url), 'utf8'));
const productionPolicy = json('../config/review-risk-policy.json');
// The production policy registers no repository rule; the mechanism is exercised with this fixture only.
const fixtureRule = Object.freeze({ repository: 'example/static-portal', code_paths: ['^web/(app|changelog)\\.js$'],
  test_paths: ['^tests/test_web\\.cjs$', '^tests/test_changelog_web\\.cjs$'] });
const riskPolicy = { ...productionPolicy, fast_repository_rules: [fixtureRule] };
const quotaPools = json('../config/review-model-quota-pools.json');
const pinnedIndex = json('../config/review-certification-index.json');
const pinnedInventory = JSON.parse(readConfig(pinnedIndex.cli_inventory.path));
const observedCatalog = json('./fixtures/review-model-catalog.runtime-observed.json');
const candidateCatalog = json('./fixtures/review-model-catalog.candidate.json');

const OPUS = 'claude-opus-5-5-high';
const SONNET = 'claude-sonnet-5-5-high';
const HYDROGEN = 'gemini-4-hydrogen-high';
const HYDROGEN_MEDIUM = 'gemini-4-hydrogen-medium';
const NEON = 'gemini-4-neon-high';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const FAST_REPOSITORY = fixtureRule.repository;

const binding = Object.freeze({ workflowRunId: '176', runAttempt: 1, headSha: HEAD, mode: 'off', decisionLlmEnabled: true });
const evidence = (overrides = {}) => ({
  cliAvailableModels: pinnedInventory.models,
  cli_available_models: pinnedInventory.models,
  index: pinnedIndex,
  revokedRefs: [],
  inventorySha256: pinnedIndex.cli_inventory.sha256,
  cliBinarySha256: pinnedInventory.cli_binary_sha256,
  readEvidence: readConfig,
  ...overrides,
});
const rateLimited = { status: 'decision_unavailable', reason: 'http_error', httpStatus: 429 };
const recommend = choice => ({ status: 'decision_available', choice,
  probabilities: choice === 'fast' ? { fast: 0.9, deep: 0.1 } : { fast: 0.1, deep: 0.9 }, confidence: 0.9 });

// Drives the real extractor, so test detection and review scope gaps are not hand-written.
async function classify(files, { repository = FAST_REPOSITORY, excluded = [], policy = riskPolicy } = {}) {
  const records = files.map(file => ({ status: 'M', additions: 5, deletions: 1, ...(typeof file === 'string' ? { path: file } : file) }));
  const nul = lines => Buffer.from(lines.map(line => line + '\0').join(''));
  const runGit = async (_command, args) => {
    if (args[0] === 'rev-parse') return Buffer.from(HEAD + '\n');
    if (args[0] === 'merge-base') return Buffer.from(BASE + '\n');
    if (args.includes('--name-status')) return nul(records.flatMap(r => [r.status, r.path]));
    if (args.includes('--numstat')) return nul(records.map(r => `${r.additions}\t${r.deletions}\t${r.path}`));
    return nul(records.flatMap(r => [
      `:${r.status === 'A' ? '000000' : '100644'} ${r.status === 'D' ? '000000' : '100644'} ${BASE} ${HEAD} ${r.status}`, r.path]));
  };
  const preview = { reviewable_files: records.filter(r => !excluded.includes(r.path)).map(r => ({ path: r.path })) };
  const features = await extractPRFeatures({ cwd: '/unused', baseRef: 'master', headSha: HEAD, preview, runGit });
  assert.equal(features.features_incomplete, false);
  return classifyPRRisk(features, policy, { repository });
}

const select = (features, { catalog = candidateCatalog, decision = rateLimited, evidenceOverrides } = {}) =>
  selectReviewRoute({ mode: 'off', decisionLlmEnabled: true, features, decision,
    certifiedCatalog: { catalog, evidence: evidence(evidenceOverrides) }, runBinding: binding });

test('a safe allowlisted code change selects a non-Opus fast primary', async () => {
  const features = await classify(['web/app.js']);
  assert.equal(features.classification_status, 'allowlisted_low_risk_code');
  const route = select(features);
  assert.equal(route.selectedStrategy, 'fast');
  assert.equal(route.selectedReviewModel, HYDROGEN_MEDIUM);
  assert.deepEqual(route.fallbackModels, []);
});

test('a companion regression test keeps the change fast only while it is inside the review scope', async () => {
  const files = ['web/app.js', 'tests/test_web.cjs'];
  const reviewed = await classify(files);
  assert.equal(reviewed.test_files_changed, true);
  assert.equal(reviewed.review_scope_gap, false);
  assert.equal(select(reviewed).selectedReviewModel, HYDROGEN_MEDIUM);

  const unreviewed = await classify(files, { excluded: ['tests/test_web.cjs'] });
  assert.equal(unreviewed.review_scope_gap, true);
  assert.equal(unreviewed.risk_floor, 'deep');
});

test('a companion low-risk document update keeps the change fast', async () => {
  const features = await classify(['web/app.js', 'tests/test_web.cjs', 'README.md', 'docs/guide.md']);
  assert.equal(features.risk_floor, 'fast');
});

test('companion tests and documents do not count against the small code limit but a large change is still deep', async () => {
  const companion = await classify(['web/app.js', { path: 'tests/test_web.cjs', additions: 200 }]);
  assert.equal(companion.change_size, 'medium');
  assert.equal(companion.risk_floor, 'fast');
  assert.equal((await classify([{ path: 'web/app.js', additions: 99, deletions: 1 }])).risk_floor, 'deep');
  assert.equal((await classify(['web/app.js', { path: 'tests/test_web.cjs', additions: 600 }])).risk_floor, 'deep');
});

test('security related changes stay deep', async () => {
  for (const files of [
    ['web/auth.js'],
    ['web/app.js', 'tests/test_token.cjs'],
    ['web/app.js', 'docs/security.md'],
    ['web/app.js', 'AGENTS.md'],
    ['web/app.js', '.github/workflows/ci.yml'],
  ]) {
    const features = await classify(files);
    assert.equal(features.risk_floor, 'deep', files.join());
    assert.equal(select(features).selectedReviewModel, OPUS, files.join());
  }
});

test('unclassified, out-of-scope and test-weakening changes are never forced to fast', async () => {
  const cases = {
    'repository without a rule': [['web/app.js'], { repository: 'yohi/aegis' }],
    'repository unknown': [['web/app.js'], { repository: null }],
    'code outside the allowlist': [['compass.py']],
    'one code file outside the allowlist': [['web/app.js', 'web/audit.js']],
    'test outside the allowlist': [['web/app.js', 'tests/test_model_selection_web.cjs']],
    'test only': [['tests/test_web.cjs']],
    'deleted test': [['web/app.js', { path: 'tests/test_web.cjs', status: 'D', additions: 0 }]],
    'fixture': [['web/app.js', 'tests/fixtures/data.js']],
    'generated': [['web/app.js', 'web/generated/client.js']],
    'unlisted document': [['web/app.js', 'CHANGELOG.md']],
    'excluded superpowers plan': [['web/app.js', 'docs/superpowers/plans/a.md'], { excluded: ['docs/superpowers/plans/a.md'] }],
    'six files': [['web/app.js', 'web/changelog.js', 'tests/test_web.cjs', 'tests/test_changelog_web.cjs', 'README.md', 'docs/a.md']],
  };
  for (const [name, [files, options]] of Object.entries(cases)) {
    assert.equal((await classify(files, options)).risk_floor, 'deep', name);
  }
});

test('repository rules reject broad or malformed trusted policy entries', async () => {
  const features = await classify(['web/app.js']);
  const rule = fixtureRule;
  for (const rules of [
    {},
    [{ ...rule, code_paths: [] }],
    [{ ...rule, code_paths: ['src/'] }],
    [{ ...rule, test_paths: ['.*'] }],
    [{ ...rule, repository: '*' }],
    [{ ...rule, extra: true }],
    [rule, rule],
  ]) {
    assert.throws(() => classifyPRRisk(features, { ...riskPolicy, fast_repository_rules: rules }, { repository: FAST_REPOSITORY }),
      /Trusted risk policy is invalid/);
  }
});

const withRule = overrides => ({ ...riskPolicy, fast_repository_rules: [{ ...fixtureRule, ...overrides }] });

async function fastChangeSets(changeSets, policy) {
  const fast = [];
  for (const files of changeSets) {
    if ((await classify(files, { policy })).risk_floor === 'fast') fast.push(files);
  }
  return fast;
}

// F-177-01: a leading ^ and a trailing $ do not anchor every branch of an alternation, so
// code_paths and test_paths have to match the whole path however the expression is grouped.
const listedCode = [['web/app.js'], ['web/changelog.js']];
const unlistedCode = [['web/app.js.backup.js'], ['xweb/changelog.js'], ['vendor/web/app.js'],
  ['archive/web/changelog.js'], ['web/changelog.js.backup.js']];
const listedTests = [['web/app.js', 'tests/test_web.cjs'], ['web/app.js', 'tests/test_changelog_web.cjs']];
const unlistedTests = ['tests/test_web.cjs.backup.cjs', 'xtests/test_changelog_web.cjs', 'vendor/tests/test_web.cjs',
  'archive/tests/test_changelog_web.cjs'].map(path => ['web/app.js', path]);

test('repository code_paths match the whole path, including every alternation branch', async () => {
  for (const pattern of ['^web/app\\.js|web/changelog\\.js$', '^web/(app|changelog)\\.js$',
    '^(?:web/app\\.js|web/changelog\\.js)$', '^web/app\\.js$|^web/changelog\\.js$']) {
    assert.deepEqual(await fastChangeSets([...listedCode, ...unlistedCode], withRule({ code_paths: [pattern] })),
      listedCode, pattern);
  }
});

test('repository test_paths match the whole path, including every alternation branch', async () => {
  for (const pattern of ['^tests/test_web\\.cjs|tests/test_changelog_web\\.cjs$',
    '^tests/test_(web|changelog_web)\\.cjs$', '^(?:tests/test_web\\.cjs|tests/test_changelog_web\\.cjs)$',
    '^tests/test_web\\.cjs$|^tests/test_changelog_web\\.cjs$']) {
    assert.deepEqual(await fastChangeSets([...listedTests, ...unlistedTests], withRule({ test_paths: [pattern] })),
      listedTests, pattern);
  }
});

test('a trailing escaped dollar is a literal character, not an end anchor that admits longer paths', async () => {
  assert.deepEqual(await fastChangeSets([['web/app.js$.js']], withRule({ code_paths: ['^web/app\\.js\\$'] })), []);
});

// Classification sees paths and sizes only, so a file that performs verification cannot be
// listed: deleting its HTTPS or digest check would still look like a small listed change.
test('the production policy keeps URL and integrity verification code out of the fast path', async () => {
  for (const path of ['web/app.js', 'web/changelog.js']) {
    const features = await classify([path], { repository: 'yohi/agent-compass', policy: productionPolicy });
    assert.equal(features.risk_floor, 'deep', path);
  }
});

test('the observed runtime catalog is reported as misaligned before activation and the candidate is not', () => {
  assert.deepEqual(findCatalogAlignmentIssues(observedCatalog, { quotaPools }), {
    errors: [{ code: 'STRATEGY_TIER_MISMATCH', strategy: 'fast' }],
    warnings: [{ code: 'INDEPENDENT_FALLBACK_MISSING', strategy: 'deep' }],
  });
  assert.deepEqual(findCatalogAlignmentIssues(candidateCatalog, { quotaPools }), { errors: [], warnings: [] });
});

test('the catalog hash helper refuses a misaligned catalog and accepts the candidate', () => {
  const hash = name => spawnSync(process.execPath, [
    new URL('./hash-review-model-catalog.mjs', import.meta.url).pathname,
    new URL(`./fixtures/review-model-catalog.${name}.json`, import.meta.url).pathname,
  ], { encoding: 'utf8' });
  const observed = hash('runtime-observed');
  assert.equal(observed.status, 1);
  assert.equal(observed.stdout, '');
  assert.match(observed.stderr, /^REVIEW_MODEL_CATALOG_NOT_ACTIVATABLE code=STRATEGY_TIER_MISMATCH strategy=fast$/m);
  const candidate = hash('candidate');
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.match(candidate.stdout, /^sha256:[a-f0-9]{64}\n$/);
  assert.equal(candidate.stderr, '');
});

test('a fast route fails closed on the observed catalog while its deep route still resolves', async () => {
  const fast = await classify(['web/app.js']);
  assert.throws(() => select(fast, { catalog: observedCatalog }), /review_model_unavailable/);
  const deep = select(await classify(['compass.py']), { catalog: observedCatalog });
  assert.equal(deep.selectedReviewModel, OPUS);
  assert.deepEqual(deep.fallbackModels, [SONNET]);
});

test('an unavailable or disagreeing decision never changes the policy strategy', async () => {
  const features = await classify(['compass.py']);
  for (const [decision, proposal, status] of [
    [rateLimited, null, 'unavailable'],
    [recommend('fast'), 'fast', 'succeeded'],
  ]) {
    const route = select(features, { decision });
    assert.equal(route.selectedStrategy, 'deep');
    assert.equal(route.selectedReviewModel, OPUS);
    assert.equal(route.decisionProposal, proposal);
    assert.equal(route.decisionStatus, status);
    assert.equal(route.routeSource, 'deterministic_fallback');
  }
});

test('revoked or tampered certification evidence rejects the candidate route', async () => {
  const features = await classify(['compass.py']);
  const hydrogen = candidateCatalog.models.find(model => model.model_id === HYDROGEN);
  const approval = pinnedIndex.certifications.find(entry => `sha256:${entry.sha256}` === hydrogen.certification_reference);
  assert.throws(() => select(features, { evidenceOverrides: { revokedRefs: [approval.approval_ref] } }), /review_model_unavailable/);
  const tampered = structuredClone(candidateCatalog);
  tampered.models.find(model => model.model_id === HYDROGEN).certification_reference = `sha256:${'0'.repeat(64)}`;
  assert.throws(() => select(features, { catalog: tampered }), /review_model_unavailable/);
});

function childFor(output, { stderr = '', exitCode = 0 } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: () => {}, once: () => {}, end: () => {} };
  child.kill = () => child.emit('close', null, 'SIGTERM');
  queueMicrotask(() => {
    child.emit('spawn');
    setTimeout(() => {
      if (output) child.stdout.emit('data', output);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', exitCode, null);
    }, 0);
  });
  return child;
}

// Opus answers 429; every other model that is actually spawned succeeds.
async function runOpusRateLimited(catalog) {
  const features = await classify(['compass.py']);
  const selected = select(features, { catalog });
  const events = [];
  const spawned = [];
  const executableIdentity = { resolvedPath: '/attested/agy', binarySha256: 'e'.repeat(64) };
  const result = await runHost({
    prompt: 'Review.', cwd: '/tmp/trusted', routingMode: 'off', decisionLlmEnabled: true,
    model: selected.selectedReviewModel, fallbackModels: selected.fallbackModels, modelCatalog: catalog,
    selectedStrategy: selected.selectedStrategy, strategyCeiling: selected.strategyCeiling,
    terminalDefaultModel: NEON, independentTerminalModel: NEON, env: { OCR_LLM_MODEL: NEON },
    executablePath: executableIdentity.resolvedPath, executableIdentity, targetRoot: '/tmp/trusted',
    readCliIdentity: () => executableIdentity, maxRetries: 0, onDiagnostic: () => {},
    onAttemptEvent: event => events.push(event),
    quotaPoolState: createQuotaPoolState({ config: quotaPools }),
    spawn: (_command, args) => {
      const model = args[args.indexOf('--model') + 1];
      spawned.push(model);
      return model === OPUS
        ? childFor('', { stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http"}\n', exitCode: 3 })
        : childFor(JSON.stringify({ schema_version: '1.0', mode: 'review', status: 'success', coverage: 1, findings: [], message: 'ok' }));
    },
  });
  const selectedRoute = serializeSelectedReviewRoute({
    route: { ...selected, status: 'degraded', reviewableCount: features.reviewable_file_count,
      selectedModelId: selected.selectedReviewModel, terminalModelId: NEON, decisionStatus: 'unavailable' },
    runBinding: binding, policyVersions: { policyVersion: '1', modelCatalogVersion: catalog.catalog_version },
  });
  return { features, selected, selectedRoute, events, spawned, result };
}

function audit({ features, selected, selectedRoute, events, result }, catalog) {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-routing-176-'));
  try {
    mkdirSync(join(runTemp, 'ocr-routing'));
    writeFileSync(join(runTemp, 'ocr-routing', 'attempts.ndjson'), events.map(JSON.stringify).join('\n') + '\n');
    const decision = createRoutingDecisionRecord({ runBinding: binding, features, decision: { latencyMs: 1, cost: null },
      egressStatus: 'allowed', route: { ...selected, decisionStatus: 'unavailable' },
      policyVersions: { policyVersion: '1', modelCatalogVersion: catalog.catalog_version } });
    const success = result.status === 'success';
    return finalizeRoutingAudit({ decision, attempts: events, reviewResult: { status: success ? 'success' : 'failed' },
      validation: { status: success ? 'passed' : 'failed' }, headCheck: { status: 'passed' }, runBinding: binding,
      policy: { repoId: 1, repo: FAST_REPOSITORY, prNumber: 1, review_scope_gap: false, features_incomplete: false },
      catalog, selectedRoute, certifiedBundle: { catalog, evidence: evidence() }, runTemp,
      resultSha256: success ? 'c'.repeat(64) : null });
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
}

test('Opus 429 skips same-pool Sonnet and reaches the certified independent-pool deep fallback', async () => {
  const run = await runOpusRateLimited(candidateCatalog);
  assert.deepEqual(run.selected.fallbackModels, [SONNET, HYDROGEN]);
  assert.equal(run.result.status, 'success');
  assert.deepEqual(run.spawned, [OPUS, HYDROGEN]);
  assert.deepEqual(run.events.filter(e => e.event === 'candidate_skipped').map(e => e.model), [SONNET]);
  const record = audit(run, candidateCatalog);
  assert.deepEqual(record.attempted_review_models, [OPUS, HYDROGEN]);
  assert.equal(record.executed_review_model, HYDROGEN);
  assert.equal(record.review_quality_measured, true);
  assert.throws(() => validateRoutingAttempts({ attempts: run.events.filter(e => e.event !== 'candidate_skipped'),
    selectedRoute: run.selectedRoute, certifiedBundle: { catalog: candidateCatalog, evidence: evidence() } }), /AUDIT_EVENT_INVALID/);
});

test('Opus 429 without an eligible independent-pool fallback fails closed, as observed in Run #2610', async () => {
  const run = await runOpusRateLimited(observedCatalog);
  assert.equal(run.result.status, 'failed');
  assert.equal(run.result.message, 'REVIEW_EXECUTION_FAILED');
  assert.deepEqual(run.spawned, [OPUS]);
  const record = audit(run, observedCatalog);
  assert.equal(record.executed_review_model, null);
  assert.equal(record.host_success_model, null);
});
