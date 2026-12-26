import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  resolveCertifiedModels,
  resolvePinnedModels,
  isPinnedTerminalModelApproved,
  validateCatalogSemantics,
  validateCatalogShape,
} from './validate-review-model-catalog.mjs';

const catalog = JSON.parse(readFileSync(new URL('../config/review-model-catalog.json', import.meta.url)));
const verified = catalog.models.map(model => ({
  certification_reference: `sha256:${'a'.repeat(64)}`,
  model_id: model.model_id,
  capability_tier: model.capability_tier,
  catalog_version: model.catalog_version,
}));
const evidence = { verifiedCertificationRefs: verified, cliAvailableModels: catalog.models.map(model => model.model_id) };
const certifiedCatalog = structuredClone(catalog);
certifiedCatalog.models = certifiedCatalog.models.map(model => ({
  ...model,
  certification_status: 'certified',
  certification_reference: `sha256:${'a'.repeat(64)}`,
}));

const pendingCertificationState = models => models.map(model => ({
  ...model,
  certification_status: 'pending',
  certification_reference: null,
}));

const readConfig = name => readFileSync(new URL('../config/' + name, import.meta.url));
const pinnedIndex = JSON.parse(readConfig('review-certification-index.json'));
const pinnedInventorySha256 = pinnedIndex.cli_inventory.sha256;

function pinnedEvidence() {
  const inventory = JSON.parse(readConfig(pinnedIndex.cli_inventory.path));
  return {
    cliAvailableModels: inventory.models,
    index: structuredClone(pinnedIndex),
    revokedRefs: [],
    inventorySha256: pinnedInventorySha256,
    cliBinarySha256: JSON.parse(readConfig(pinnedIndex.cli_inventory.path)).cli_binary_sha256,
    readEvidence: readConfig,
  };
}

function pinnedEvidenceWithCertificateMutation(modelId, mutateCertificate) {
  const candidate = structuredClone(catalog);
  const model = candidate.models.find(item => item.model_id === modelId);
  const pinned = pinnedEvidence();
  const index = pinned.index;
  const entryIndex = index.certifications.findIndex(entry =>
    `sha256:${entry.sha256}` === model.certification_reference);
  const entry = index.certifications[entryIndex];
  const certificate = JSON.parse(readConfig(entry.path));
  mutateCertificate(certificate);
  const bytes = Buffer.from(JSON.stringify(certificate));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const path = `routing-evidence/test-pinned-${modelId}.json`;
  index.certifications[entryIndex] = { ...entry, path, sha256: digest };
  model.certification_reference = `sha256:${digest}`;
  return {
    catalog: candidate,
    evidence: {
      ...pinned,
      index,
      readEvidence: evidencePath => evidencePath === path ? bytes : pinned.readEvidence(evidencePath),
    },
  };
}

test('accepts the R4 pending catalog shape and rejects unknown root/model properties', () => {
  assert.doesNotThrow(() => validateCatalogShape(catalog));
  assert.throws(() => validateCatalogShape({ ...catalog, surprise: true }));
  assert.throws(() => validateCatalogShape({
    ...catalog,
    models: [{ ...catalog.models[0], surprise: true }, catalog.models[1]],
  }));
});

test('rejects duplicate model IDs and model catalog version mismatches', () => {
  assert.throws(() => validateCatalogSemantics({
    ...catalog,
    models: [catalog.models[0], { ...catalog.models[1], model_id: catalog.models[0].model_id }],
  }, evidence), /duplicate_model_id/);
  assert.throws(() => validateCatalogSemantics({
    ...catalog,
    models: [{ ...catalog.models[0], catalog_version: '0.9.0' }, catalog.models[1]],
  }, evidence), /catalog_version_mismatch/);
});

test('rejects fallback self references', () => {
  const self = structuredClone(catalog);
  self.models[0].allowed_fallbacks = [self.models[0].model_id];
  assert.throws(() => validateCatalogSemantics(self, evidence), /fallback_self_reference/);
});

test('detects a cycle between same-tier models independently of tier degradation', () => {
  const cycle = structuredClone({ ...catalog, models: pendingCertificationState(catalog.models) });
  const deepPreferred = {
    model_id: 'deep-test-model',
    capability_tier: 'deep',
    certification_status: 'pending',
    certification_reference: null,
    allowed_fallbacks: [],
    catalog_version: catalog.catalog_version,
  };
  cycle.models[1].capability_tier = 'fast';
  cycle.models.push(deepPreferred);
  cycle.strategies.deep.preferred_model_id = deepPreferred.model_id;
  cycle.models[0].allowed_fallbacks = [cycle.models[1].model_id];
  cycle.models[1].allowed_fallbacks = [cycle.models[0].model_id];
  assert.throws(() => validateCatalogSemantics(cycle, {
    ...evidence,
    cliAvailableModels: [...evidence.cliAvailableModels, deepPreferred.model_id],
  }), /fallback_cycle/);
});

test('rejects a deep-to-fast fallback independently of fallback cycles', () => {
  const degrading = structuredClone({ ...catalog, models: pendingCertificationState(catalog.models) });
  degrading.strategies.fast.preferred_model_id = degrading.models[1].model_id;
  degrading.strategies.deep.preferred_model_id = degrading.models[0].model_id;
  degrading.models[0].capability_tier = 'deep';
  degrading.models[1].capability_tier = 'fast';
  degrading.models[0].allowed_fallbacks = [degrading.models[1].model_id];
  assert.throws(() => validateCatalogSemantics(degrading, evidence), /tier_degradation/);
});

test('rejects absent preferred and fallback model IDs', () => {
  const preferred = structuredClone(catalog);
  preferred.strategies.fast.preferred_model_id = 'absent';
  assert.throws(() => validateCatalogSemantics(preferred, evidence), /preferred_model_missing/);
  const fallback = structuredClone(catalog);
  fallback.models[0].allowed_fallbacks = ['absent'];
  assert.throws(() => validateCatalogSemantics(fallback, evidence), /fallback_model_missing/);
});

test('refuses pending, suspended, and revoked models as primary or fallback', () => {
  for (const status of ['pending', 'suspended', 'revoked']) {
    const candidate = structuredClone(catalog);
    const primary = candidate.models.find(model => model.model_id === 'gemini-4-hydrogen-medium');
    primary.certification_status = status;
    primary.certification_reference = null;
    assert.doesNotThrow(() => validateCatalogShape(candidate));
    assert.throws(() => resolveCertifiedModels(candidate, 'fast', evidence), /review_model_unavailable/);

    const fallback = structuredClone(certifiedCatalog);
    fallback.strategies.fast.preferred_model_id = 'gemini-3.8-flash-medium';
    const fallbackModel = fallback.models.find(model => model.model_id === 'gemini-4-hydrogen-high');
    fallbackModel.certification_status = status;
    fallbackModel.certification_reference = null;
    fallback.models.find(model => model.model_id === 'gemini-3.8-flash-medium').allowed_fallbacks = [fallbackModel.model_id];
    assert.doesNotThrow(() => validateCatalogShape(fallback));
    assert.throws(() => resolveCertifiedModels(fallback, 'fast', evidence), /review_model_unavailable/);
  }
});

test('requires trusted evidence bound to the exact certification reference and model metadata', () => {
  const invalidEvidence = { ...evidence, verifiedCertificationRefs: [] };
  assert.throws(() => validateCatalogSemantics(certifiedCatalog, invalidEvidence), /certification_reference_unverified/);
  assert.throws(() => resolveCertifiedModels(certifiedCatalog, 'fast', invalidEvidence), /review_model_unavailable/);
});

test('fails closed when any certification evidence binding field mismatches', () => {
  const mismatchCases = [
    ['model_id', { model_id: 'different-model' }],
    ['capability_tier', { capability_tier: 'deep' }],
    ['catalog_version', { catalog_version: '2.0.0' }],
    ['certification_reference', { certification_reference: `sha256:${'b'.repeat(64)}` }],
  ];

  for (const [field, mismatch] of mismatchCases) {
    const mismatchedEvidence = {
      ...evidence,
      verifiedCertificationRefs: evidence.verifiedCertificationRefs.map((reference, index) =>
        index === 0 ? { ...reference, ...mismatch } : reference,
      ),
    };
    assert.throws(() => resolveCertifiedModels(certifiedCatalog, 'fast', mismatchedEvidence), error => {
      assert.equal(error.message, 'review_model_unavailable', field);
      assert.doesNotMatch(error.message, /gemini-|claude-/);
      return true;
    });
  }
});

test('resolves certified primary and fallback models for fast and deep strategies', () => {
  assert.deepEqual(resolveCertifiedModels(certifiedCatalog, 'fast', evidence), {
    primaryModelId: 'gemini-4-hydrogen-medium',
    allowedFallbackModels: [],
    capabilityTier: 'fast',
  });
  assert.deepEqual(resolveCertifiedModels(certifiedCatalog, 'deep', evidence), {
    primaryModelId: 'claude-opus-5-5-high',
    allowedFallbackModels: [
      'claude-sonnet-5-5-high',
      'gemini-4-hydrogen-high',
    ],
    capabilityTier: 'deep',
  });
});

test('accepts the pending example catalog during semantic validation', () => {
  assert.doesNotThrow(() => validateCatalogSemantics({ ...catalog, models: pendingCertificationState(catalog.models) }, evidence));
});

test('does not resolve an unavailable deep model or return any model ID', () => {
  assert.throws(() => resolveCertifiedModels(certifiedCatalog, 'deep', {
    ...evidence,
    cliAvailableModels: [catalog.models[0].model_id],
  }), error => error.message.includes('review_model_unavailable') && !error.message.includes(catalog.models[1].model_id));
});

test('requires non-degrading capability tiers and rejects duplicate fallbacks', () => {
  const degrading = structuredClone(certifiedCatalog);
  degrading.strategies.deep.preferred_model_id = degrading.models[0].model_id;
  assert.throws(() => validateCatalogSemantics(degrading, evidence), /tier_degradation/);
  const duplicates = structuredClone(catalog);
  duplicates.models[0].allowed_fallbacks = [catalog.models[1].model_id, catalog.models[1].model_id];
  assert.throws(() => validateCatalogSemantics(duplicates, evidence), /duplicate_fallback/);
});

test('keeps pending models unavailable even when catalog and CLI names match', () => {
  const pending = structuredClone(catalog);
  const high = pending.models.find(model => model.model_id === 'gemini-4-hydrogen-high');
  high.certification_status = 'pending';
  high.certification_reference = null;
  assert.throws(() => resolveCertifiedModels(pending, 'deep', evidence), error => {
    assert.match(error.message, /review_model_unavailable/);
    assert.doesNotMatch(error.message, /gemini-|claude-/);
    return true;
  });
});

test('RED 3-1: rejects a pending model missing from the CLI inventory', () => {
  assert.throws(() => validateCatalogSemantics(catalog, {
    ...evidence,
    cliAvailableModels: [],
  }), /model_unavailable/);
});

test('accepts extra CLI inventory IDs while requiring every catalog model in the inventory', () => {
  const extraInventory = {
    ...evidence,
    cliAvailableModels: [...evidence.cliAvailableModels, 'gemini-3.8-flash-legacy'],
  };
  assert.ok(catalog.models.every(model => extraInventory.cliAvailableModels.includes(model.model_id)));
  assert.doesNotThrow(() => validateCatalogSemantics({ ...catalog, models: pendingCertificationState(catalog.models) }, extraInventory));
});

test('RED 3-1: rejects a root/model catalog_version mismatch', () => {
  const mismatched = structuredClone(catalog);
  const [major, minor, patch] = catalog.catalog_version.split('.').map(Number);
  mismatched.catalog_version = `${major}.${minor}.${patch + 1}`;
  assert.throws(() => validateCatalogSemantics(mismatched, evidence), /catalog_version_mismatch/);
});

test('RED 3-1: rejects preferred/fallback references to a model with a mismatched catalog_version', () => {
  const oldRef = structuredClone(catalog);
  oldRef.models[1].catalog_version = '0.9.0';
  assert.throws(() => validateCatalogSemantics(oldRef, evidence), /catalog_version_mismatch/);
});

test('off-mode pinned resolver selects only allowlisted models from exact CLI snapshot', () => {
  const available = pinnedEvidence();
  assert.deepEqual(resolvePinnedModels(catalog, 'deep', available), {
    primaryModelId: 'claude-opus-5-5-high',
    allowedFallbackModels: ['claude-sonnet-5-5-high', 'gemini-4-hydrogen-high'],
    capabilityTier: 'deep',
  });
  for (const missing of ['claude-opus-5-5-high', 'gemini-4-hydrogen-high']) {
    assert.throws(() => resolvePinnedModels(catalog, 'deep', {
      cliAvailableModels: available.cliAvailableModels.filter(model => model !== missing),
    }), /review_model_unavailable/);
  }
  const pendingPrimary = structuredClone(catalog);
  pendingPrimary.models.find(model => model.model_id === 'claude-opus-5-5-high').certification_status = 'pending';
  pendingPrimary.models.find(model => model.model_id === 'claude-opus-5-5-high').certification_reference = null;
  assert.throws(() => resolvePinnedModels(pendingPrimary, 'deep', available), /review_model_unavailable/);
  const pendingFallback = structuredClone(catalog);
  pendingFallback.models.find(model => model.model_id === 'gemini-4-hydrogen-high').certification_status = 'pending';
  pendingFallback.models.find(model => model.model_id === 'gemini-4-hydrogen-high').certification_reference = null;
  assert.throws(() => resolvePinnedModels(pendingFallback, 'deep', available), /review_model_unavailable/);
  assert.throws(() => resolvePinnedModels(catalog, 'invalid', available), /review_model_unavailable/);
  assert.throws(() => resolvePinnedModels(catalog, 'deep', {
    ...available, revokedRefs: [available.index.cli_inventory.approval_ref],
  }), /review_model_unavailable/);
  const opusApproval = available.index.certifications.find(entry =>
    `sha256:${entry.sha256}` === catalog.models.find(model =>
      model.model_id === 'claude-opus-5-5-high').certification_reference).approval_ref;
  assert.throws(() => resolvePinnedModels(catalog, 'deep', {
    ...available, revokedRefs: [opusApproval],
  }), /review_model_unavailable/);
  assert.throws(() => resolvePinnedModels(catalog, 'deep', { cliAvailableModels: ['claude-opus-5-5-high'] }), /review_model_unavailable/);
});

test('pinned resolver and terminal approval reject a valid certificate hash belonging to another model', () => {
  const candidate = structuredClone(catalog);
  const opus = candidate.models.find(model => model.model_id === 'claude-opus-5-5-high');
  opus.certification_reference = candidate.models.find(model => model.model_id === 'gemini-4-hydrogen-high').certification_reference;
  const pinned = pinnedEvidence();
  assert.throws(() => resolvePinnedModels(candidate, 'deep', pinned), /review_model_unavailable/);
  assert.equal(isPinnedTerminalModelApproved(candidate, opus.model_id, pinned), false);
});

test('pinned resolvers reject certification evidence bound to another model, tier, version, or CLI inventory', () => {
  const modelId = 'claude-opus-5-5-high';
  const mismatches = [
    ['model_id', certificate => { certificate.model_id = 'gemini-4-hydrogen-high'; }],
    ['capability_tier', certificate => { certificate.capability_tier = 'fast'; }],
    ['catalog_version', certificate => { certificate.catalog_version = '2.0.0'; }],
  ];
  for (const [field, mutateCertificate] of mismatches) {
    const { catalog: candidate, evidence: pinned } =
      pinnedEvidenceWithCertificateMutation(modelId, mutateCertificate);
    assert.throws(() => resolvePinnedModels(candidate, 'deep', pinned), /review_model_unavailable/, field);
    assert.equal(isPinnedTerminalModelApproved(candidate, modelId, pinned), false, field);
  }
  const wrongInventory = { ...pinnedEvidence(), inventorySha256: '0'.repeat(64) };
  assert.throws(() => resolvePinnedModels(catalog, 'deep', wrongInventory), /review_model_unavailable/);
  assert.equal(isPinnedTerminalModelApproved(catalog, modelId, wrongInventory), false);
  const wrongCli = { ...pinnedEvidence(), cliBinarySha256: '0'.repeat(64) };
  assert.throws(() => resolvePinnedModels(catalog, 'deep', wrongCli), /review_model_unavailable/);
  assert.equal(isPinnedTerminalModelApproved(catalog, modelId, wrongCli), false);
});

test('pinned resolvers fail closed when certification bytes are missing or corrupt', () => {
  const modelId = 'claude-opus-5-5-high';
  const model = catalog.models.find(item => item.model_id === modelId);
  const entry = pinnedIndex.certifications.find(item => `sha256:${item.sha256}` === model.certification_reference);
  const missing = { ...pinnedEvidence(), readEvidence: path => {
    if (path === entry.path) throw new Error('missing pinned certificate');
    return readConfig(path);
  } };
  assert.throws(() => resolvePinnedModels(catalog, 'deep', missing), /review_model_unavailable/);
  assert.equal(isPinnedTerminalModelApproved(catalog, modelId, missing), false);
  const corrupt = { ...pinnedEvidence(), readEvidence: path =>
    path === entry.path ? Buffer.from('{"model_id":"forged"}') : readConfig(path) };
  assert.throws(() => resolvePinnedModels(catalog, 'deep', corrupt), /review_model_unavailable/);
  assert.equal(isPinnedTerminalModelApproved(catalog, modelId, corrupt), false);
});

test('terminal OCR_LLM_MODEL can differ from fast preferred but must be pinned and unrevoked', () => {
  const terminal = 'gpt-oss-120b-medium';
  assert.notEqual(terminal, catalog.strategies.fast.preferred_model_id);
  const pinned = pinnedEvidence();
  const terminalApproval = pinned.index.certifications.find(item =>
    `sha256:${item.sha256}` === catalog.models.find(model => model.model_id === terminal).certification_reference).approval_ref;
  assert.equal(isPinnedTerminalModelApproved(catalog, terminal, pinned), true);
  assert.equal(isPinnedTerminalModelApproved(catalog, 'not-in-catalog', pinned), false);
  assert.equal(isPinnedTerminalModelApproved(catalog, terminal, {
    ...pinned, cliAvailableModels: pinned.cliAvailableModels.filter(id => id !== terminal),
  }), false);
  assert.equal(isPinnedTerminalModelApproved(catalog, terminal, {
    ...pinned, revokedRefs: [terminalApproval],
  }), false);
  assert.equal(isPinnedTerminalModelApproved(catalog, terminal, {
    ...pinned, revokedRefs: [pinned.index.cli_inventory.approval_ref],
  }), false);
  const tampered = structuredClone(catalog);
  tampered.models.find(model => model.model_id === terminal).certification_status = 'pending';
  assert.equal(isPinnedTerminalModelApproved(tampered, terminal, pinned), false);
  assert.equal(isPinnedTerminalModelApproved(catalog, terminal, { ...pinned, index: null }), false);
});


test('Issue 176 Hydrogen certifications bind scoped Owner approvals to the existing pinned CLI evidence', () => {
  const readConfig = name => readFileSync(new URL('../config/' + name, import.meta.url));
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const index = JSON.parse(readConfig('review-certification-index.json'));
  const registry = JSON.parse(readConfig('routing-authorization.json'));
  const models = ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high'];
  const inventoryBytes = readConfig(index.cli_inventory.path);
  const inventory = JSON.parse(inventoryBytes);
  const inventoryHash = digest(inventoryBytes);
  assert.equal(index.cli_inventory.sha256, inventoryHash);
  assert.equal(inventory.cli_binary_sha256,
    '9db59b6371107b939befa9c507c0a24989fda974e75d81d8529f3689ef7322e5');
  const expectedTier = { 'gemini-4-hydrogen-medium': 'fast', 'gemini-4-hydrogen-high': 'deep' };
  for (const modelId of models) {
    const model = catalog.models.find(item => item.model_id === modelId);
    const entry = index.certifications.find(item => `sha256:${item.sha256}` === model.certification_reference);
    assert.ok(entry, modelId);
    const certificateBytes = readConfig(entry.path);
    const capabilityPath = `routing-evidence/pro-capability-${modelId}-20261226.json`;
    const capabilityBytes = readConfig(capabilityPath);
    const certificate = JSON.parse(certificateBytes);
    const capability = JSON.parse(capabilityBytes);
    const certificateHash = digest(certificateBytes);
    const capabilityHash = digest(capabilityBytes);
    assert.equal(entry.sha256, certificateHash);
    assert.equal(model.capability_tier, expectedTier[modelId]);
    assert.equal(model.certification_status, 'certified');
    assert.equal(certificate.model_id, modelId);
    assert.equal(certificate.capability_tier, expectedTier[modelId]);
    assert.equal(certificate.catalog_version, catalog.catalog_version);
    assert.equal(certificate.capability_evidence_sha256, capabilityHash);
    assert.equal(certificate.cli_evidence_sha256, inventoryHash);
    assert.equal(capability.model_id, modelId);
    assert.equal(capability.capability_tier, expectedTier[modelId]);
    assert.match(capability.quality_basis.join(' '), /51886061803/);
    assert.match(capability.quality_basis.join(' '), /51886241188/);
    assert.match(capability.decision, /No review-quality metric is claimed/);
    assert.ok(inventory.models.includes(modelId));

    const refs = [entry.approval_ref, `OWNER-CAPABILITY-${modelId.toUpperCase()}-ISSUE-176-20261226`];
    const hashes = [certificateHash, capabilityHash];
    for (let i = 0; i < refs.length; i++) {
      const approvals = registry.approvals.filter(approval => approval.ref === refs[i]);
      assert.equal(approvals.length, 1, refs[i]);
      assert.equal(approvals[0].kind, 'model');
      assert.equal(approvals[0].subject_sha256, `sha256:${hashes[i]}`);
      assert.equal(approvals[0].repo_id, 1318645969);
      assert.equal(approvals[0].full_name, 'yohi/ocr-app');
      assert.equal(approvals[0].issued_at, certificate.issued_at);
      assert.equal(approvals[0].expires_at, certificate.expires_at);
      assert.ok(!registry.revoked_refs.includes(refs[i]));
    }
  }
  const pinned = { cliAvailableModels: inventory.models, index, revokedRefs: registry.revoked_refs,
    inventorySha256: inventoryHash, cliBinarySha256: inventory.cli_binary_sha256, readEvidence: readConfig };
  assert.deepEqual(resolvePinnedModels(catalog, 'fast', pinned).allowedFallbackModels, []);
  assert.deepEqual(resolvePinnedModels(catalog, 'deep', pinned).allowedFallbackModels,
    ['claude-sonnet-5-5-high', 'gemini-4-hydrogen-high']);
  assert.equal(isPinnedTerminalModelApproved(catalog, 'gemini-4-hydrogen-high', pinned), true);
  assert.equal(isPinnedTerminalModelApproved(catalog, 'gemini-4-hydrogen-high',
    { ...pinned, revokedRefs: ['OWNER-MODEL-CERT-GEMINI-4-HYDROGEN-HIGH-ISSUE-176-20261226'] }), false);
  assert.equal(isPinnedTerminalModelApproved(catalog, 'gemini-4-hydrogen-high',
    { ...pinned, cliAvailableModels: inventory.models.filter(item => item !== 'gemini-4-hydrogen-high') }), false);
  assert.equal(isPinnedTerminalModelApproved(catalog, 'gemini-4-hydrogen-high',
    { ...pinned, revokedRefs: [index.cli_inventory.approval_ref] }), false);
});

test('Issue 176 catalog resolves the scoped Hydrogen routes through the pinned off-mode contract', () => {
  const pinned = pinnedEvidence();
  const fast = resolvePinnedModels(catalog, 'fast', pinned);
  const deep = resolvePinnedModels(catalog, 'deep', pinned);
  assert.deepEqual(fast, {
    primaryModelId: 'gemini-4-hydrogen-medium',
    allowedFallbackModels: [],
    capabilityTier: 'fast',
  });
  assert.deepEqual(deep, {
    primaryModelId: 'claude-opus-5-5-high',
    allowedFallbackModels: ['claude-sonnet-5-5-high', 'gemini-4-hydrogen-high'],
    capabilityTier: 'deep',
  });
  assert.equal(catalog.unknown_risk_strategy, 'deep');
  assert.deepEqual(catalog.models.find(model => model.model_id === 'claude-opus-5-5-high').allowed_fallbacks,
    ['claude-sonnet-5-5-high', 'gemini-4-hydrogen-high']);
  assert.deepEqual(catalog.models.find(model => model.model_id === 'gemini-4-hydrogen-medium').allowed_fallbacks, []);
});
