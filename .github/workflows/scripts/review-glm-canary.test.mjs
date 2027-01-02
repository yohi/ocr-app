import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { readGlmCanaryGrant, assertGlmCanaryScope, assertGlmCanaryTarget, assertGlmCanaryPlan, glmCanaryCatalog } from './review-glm-canary.mjs';

const model = 'ollama-cloud/glm-5.3-flash';
const repository = 'yohi/ocr-app';
const runtime = '4a9e0fcd498275585112075c4e49a8f821840aeeb9165a1e49e3bb46e72d0be9';
const now = Date.parse('2027-01-02T03:00:00.000Z');
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const rules = readFileSync(new URL('../config/markdown-review-rules.json', import.meta.url));
const ruleSha256 = createHash('sha256').update(rules).digest('hex');
const grant = {
  repository, repo_id: 7, pr_number: 12, head_sha: head, base_sha: base, run_number: 23,
  model_id: model, runtime_sha256: runtime, gateway_identity_sha256: 'c'.repeat(64),
  review_rules_sha256: ruleSha256,
  expires_at: '2027-01-02T04:00:00.000Z', approval_ref: 'OWNER-CANARY-1',
  data_transfer_approved: true, max_requests: 12,
};
const env = {
  GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_OWNER_ID: '45', GITHUB_ACTOR_ID: '45',
  GITHUB_REF: 'refs/heads/master', GITHUB_REF_PROTECTED: 'true',
  GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/ocr-engine.yml@refs/heads/master`,
  GITHUB_RUN_NUMBER: '23', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'repository_dispatch',
  DECISION_ROUTING_MODE: 'off', DECISION_LLM_ENABLED: 'false', REVIEW_MODEL_ROUTING_ENABLED: 'true',
  OCR_CODEGRAPH_PHASE_A_MODE: 'off',
};
const event = {
  action: 'open_code_review_glm_canary', sender: { id: 45, type: 'User' },
  client_payload: { target_repo: repository, head_repo: repository, pr_number: 12, commit_sha: head, base_ref: 'master' },
};
const load = (options = {}) => readGlmCanaryGrant({ env, event, rawGrant: JSON.stringify(grant), ruleSha256, now, ...options });

test('only the approved first run of the protected workflow receives a Canary grant', () => {
  assert.deepEqual(load(), grant);
  assert.equal(load({ event: { ...event, action: 'open_code_review_trigger' }, rawGrant: '' }), null);
  for (const change of [
    { GITHUB_REF_PROTECTED: 'false' }, { GITHUB_ACTOR_ID: '46' }, { GITHUB_RUN_NUMBER: '24' },
    { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_WORKFLOW_REF: 'other.yml' }, { DECISION_LLM_ENABLED: 'true' },
    { REVIEW_MODEL_ROUTING_ENABLED: 'false' }, { DECISION_ROUTING_MODE: 'shadow' }, { OCR_CODEGRAPH_PHASE_A_MODE: 'enabled' },
  ]) assert.throws(() => load({ env: { ...env, ...change } }), /GLM_CANARY_DENIED/);
  assert.throws(() => load({ event: { ...event, sender: { id: 45, type: 'Bot' } } }), /GLM_CANARY_DENIED/);
});

test('missing approval, expired grant and different PR, repository, HEAD or model are refused', () => {
  for (const change of [
    { repo_id: 0 }, { repository: 'yohi/another' }, { pr_number: 13 }, { head_sha: 'e'.repeat(40) },
    { expires_at: new Date(now).toISOString() }, { data_transfer_approved: false }, { model_id: 'other' },
    { repository: [repository] }, { head_sha: [head] }, { approval_ref: ['OWNER-CANARY-1'] },
    { runtime_sha256: 'e'.repeat(64) }, { max_requests: 13 },
  ]) assert.throws(() => load({ rawGrant: JSON.stringify({ ...grant, ...change }) }), /GLM_CANARY_DENIED/);
  assert.throws(() => load({ rawGrant: '' }), /GLM_CANARY_DENIED/);
  assert.throws(() => load({
    event: { ...event, client_payload: { ...event.client_payload, head_repo: 'fork/ocr-app' } },
  }), /GLM_CANARY_DENIED/);
});

test('Canary grant binds the exact trusted review rules before Native inference', () => {
  assert.deepEqual(load(), grant);
  for (const changedRuleSha256 of [undefined, '', 'not-a-sha256', 'd'.repeat(64)]) {
    const approved = { ...grant };
    if (changedRuleSha256 === undefined) delete approved.review_rules_sha256;
    else approved.review_rules_sha256 = changedRuleSha256;
    assert.throws(() => load({ rawGrant: JSON.stringify(approved) }), /GLM_CANARY_DENIED/);
  }
  assert.throws(() => load({ ruleSha256: 'e'.repeat(64) }), /GLM_CANARY_DENIED/);
  assert.throws(() => load({ ruleSha256: undefined }), /GLM_CANARY_DENIED/);
});

test('workflow hashes the trusted rule bytes for canary authorization before Native can run', () => {
  const workflow = readFileSync(new URL('../ocr-engine.yml', import.meta.url), 'utf8');
  const authorization = workflow.slice(workflow.indexOf('- name: Authorize GLM Fast Review canary'),
    workflow.indexOf('- name: Parse PR target metadata'));
  assert.match(authorization, /createHash\(['"]sha256['"]\)/);
  assert.match(authorization, /config\/markdown-review-rules\.json/);
  assert.match(authorization, /ruleSha256/);
  assert.match(authorization, /readGlmCanaryGrant\(\{[^}]*ruleSha256/s);
  assert.ok(workflow.indexOf('- name: Authorize GLM Fast Review canary') <
    workflow.indexOf('- name: Run Antigravity review host'));
  assert.match(workflow, /rulePath: 'self-repo\/\.github\/workflows\/config\/markdown-review-rules\.json'/);
});

test('authoritative PR identity and any unresolved thread can block admission', () => {
  const repo = { id: 7, full_name: repository, owner: { id: 45 } };
  const pull = { number: 12, state: 'open', head: { sha: head, repo }, base: { sha: base, ref: 'master', repo } };
  const options = { grant, pull, baseRef: 'master', ownerId: '45', openThreads: [] };
  assert.doesNotThrow(() => assertGlmCanaryTarget(options));
  for (const change of [
    { pull: { ...pull, number: 13 } }, { pull: { ...pull, state: 'closed' } },
    { pull: { ...pull, head: { sha: head, repo: { ...repo, id: 8 } } } },
    { pull: { ...pull, head: { sha: 'e'.repeat(40), repo } } },
    { pull: { ...pull, base: { ...pull.base, sha: head } } },
    { ownerId: '46' }, { openThreads: [{ id: 'non-OCR-thread' }] }, { openThreads: null },
  ]) assert.throws(() => assertGlmCanaryTarget({ ...options, ...change }), /GLM_CANARY_DENIED/);
});

test('only one complete, classified low-risk document with fewer than 100 changed lines is eligible', () => {
  const features = {
    risk_floor: 'fast', classification_status: 'allowlisted_docs_only', change_size: 'small',
    features_incomplete: false, review_scope_gap: false, security_signal: 'metadata_not_observed',
    migration_signal: 'metadata_not_observed', all_changed_file_count: 1, reviewable_file_count: 1,
    excluded_file_count: 0, change_areas: ['docs'],
  };
  assert.doesNotThrow(() => assertGlmCanaryScope(features));
  for (const change of [
    { risk_floor: 'deep' }, { classification_status: 'high_risk_metadata' },
    { classification_status: 'unclassified_other' }, { review_scope_gap: true },
    { all_changed_file_count: 2 }, { change_size: 'medium' }, { change_areas: ['docs', 'deploy'] },
  ]) assert.throws(() => assertGlmCanaryScope({ ...features, ...change }), /GLM_CANARY_DENIED/);
});

test('the plan has a single whole-file batch at the approved snapshots', () => {
  const records = [{ path: 'README.md', id: 'first' }, { path: 'README.md', id: 'second' }];
  const context = { internalContext: { records, snapshots: { headSha: head, baseTipSha: base },
    verifiedSelection: { reviewableFiles: [{ path: 'README.md' }], excludedFiles: [] } } };
  const batch = { files: ['README.md'], recordIds: ['first', 'second'] };
  const options = { grant, context, batches: [batch] };
  assert.doesNotThrow(() => assertGlmCanaryPlan(options));
  for (const batches of [[], [batch, batch], [{ ...batch, recordIds: ['first'] }],
    [{ ...batch, files: ['README.md', 'docs/other.md'] }]]) {
    assert.throws(() => assertGlmCanaryPlan({ ...options, batches }), /GLM_CANARY_DENIED/);
  }
});

test('only the run-local Fast strategy changes and no fallback or pending model is accepted', () => {
  const entry = { model_id: model, capability_tier: 'fast', certification_status: 'certified', allowed_fallbacks: [] };
  const catalog = { models: [entry], strategies: {
    fast: { preferred_model_id: 'usual-fast' }, deep: { preferred_model_id: 'usual-deep' },
  } };
  assert.deepEqual(glmCanaryCatalog(catalog).strategies, {
    fast: { preferred_model_id: model }, deep: { preferred_model_id: 'usual-deep' },
  });
  assert.equal(catalog.strategies.fast.preferred_model_id, 'usual-fast');
  for (const change of [{ certification_status: 'pending' }, { allowed_fallbacks: ['usual-fast'] }]) {
    assert.throws(() => glmCanaryCatalog({ ...catalog, models: [{ ...entry, ...change }] }), /GLM_CANARY_DENIED/);
  }
});
