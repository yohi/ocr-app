import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { terminalModelDenialReason, terminalRevocationRef, probeTerminalModelAvailability,
  writeTerminalAuthorization, readTerminalAuthorization, independentTerminalForRoute } from './terminal-model-authorization.mjs';
import * as terminalAuthorization from './terminal-model-authorization.mjs';

const model = 'gemini-4-neon-high';
const catalog = { models: [] };
const evidence = { revokedRefs: [], index: { certifications: [] }, readEvidence: () => { throw Error('unused'); }, cliBinarySha256: 'a'.repeat(64) };
const cliIdentity = { resolvedPath: '/attested/agy', binarySha256: evidence.cliBinarySha256 };
const binding = { workflowRunId: '123', runAttempt: 1, headSha: 'b'.repeat(40), mode: 'off', decisionLlmEnabled: true };
const route = { workflow_run_id: binding.workflowRunId, run_attempt: binding.runAttempt, head_sha: binding.headSha,
  effective_mode: 'off', decision_llm_enabled: true, terminal_model_id: model };
const repoIdentity = { repo_id: 42, full_name: 'owner/repo' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function pinnedTerminalEvidence() {
  const inventory = Buffer.from(JSON.stringify({
    schema_version: '1', cli_version: '1.5.8', cli_binary_sha256: cliIdentity.binarySha256,
    models: [model], observed_at: '2026-01-01T00:00:00.000Z', expires_at: '2027-01-01T00:00:00.000Z',
  }));
  const inventorySha256 = digest(inventory);
  const certification = Buffer.from(JSON.stringify({
    schema_version: '1', model_id: model, capability_tier: 'deep', catalog_version: 'catalog-v1',
    issued_at: '2026-01-01T00:00:00.000Z', expires_at: '2027-01-01T00:00:00.000Z',
    capability_evidence_sha256: 'c'.repeat(64), cli_evidence_sha256: inventorySha256,
  }));
  const certificationSha256 = digest(certification);
  const evidenceFiles = new Map([
    ['routing-evidence/inventory.json', inventory],
    ['routing-evidence/certification.json', certification],
  ]);
  return {
    catalog: { models: [{
      model_id: model, capability_tier: 'deep', catalog_version: 'catalog-v1',
      certification_status: 'certified', certification_reference: `sha256:${certificationSha256}`,
    }] },
    evidence: {
      cli_available_models: [model], inventorySha256, cliBinarySha256: cliIdentity.binarySha256,
      index: {
        schema_version: '1',
        certifications: [{ path: 'routing-evidence/certification.json', sha256: certificationSha256, approval_ref: 'CERT-1' }],
        cli_inventory: { path: 'routing-evidence/inventory.json', sha256: inventorySha256, approval_ref: 'CLI-1' },
      },
      revokedRefs: [],
      readEvidence: path => evidenceFiles.get(path),
    },
  };
}

test('uncertified terminal is independent, but explicit denial and unsafe IDs are not', () => {
  assert.equal(terminalModelDenialReason({ model, catalog, evidence }), null);
  assert.equal(terminalModelDenialReason({ model, catalog, evidence: { ...evidence,
    revokedRefs: [terminalRevocationRef(model)] } }), 'revoked');
  assert.equal(terminalModelDenialReason({ model, catalog: { models: [{ model_id: model,
    certification_status: 'suspended' }] }, evidence }), 'revoked');
  assert.equal(terminalModelDenialReason({ model: 'github_pat_fake', catalog, evidence }), 'invalid_model');
  assert.equal(terminalModelDenialReason({ model, catalog, evidence: {} }), 'authority_unavailable');
});

test('probe uses attested executable and sends no prompt or secret environment variables', () => {
  const env = { RUNNER_TEMP: '/tmp/trusted', HOME: '/home/runner', GITHUB_TOKEN: 'secret' };
  assert.equal(probeTerminalModelAvailability({ model, cliIdentity, env, execute: (exe, args, options) => {
    assert.equal(exe, cliIdentity.resolvedPath);
    assert.deepEqual(args, ['--output-format', 'json', 'models']);
    assert.equal(options.cwd, env.RUNNER_TEMP);
    assert.equal(options.env.GITHUB_TOKEN, undefined);
    return JSON.stringify({ status: 'SUCCESS', command: { name: 'models', data: { models: [{ id: model }] } } });
  } }), true);
  assert.equal(probeTerminalModelAvailability({ model, cliIdentity, env, execute: () => 'invalid' }), false);
  assert.equal(probeTerminalModelAvailability({ model, cliIdentity, env, execute: () => {
    throw Error('not available');
  } }), false);
});

test('authorization proof cannot be reused across run, repo, CLI, or revocation', () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-terminal-proof-'));
  try {
    mkdirSync(join(runTemp, 'ocr-routing'));
    const inputs = { runTemp, binding, route, model, cliIdentity, repoIdentity,
      ownerConfigurationExplicitlyConfigured: true };
    const proof = writeTerminalAuthorization(inputs);
    assert.equal(independentTerminalForRoute(proof, route, evidence), model);
    assert.deepEqual(readTerminalAuthorization({ ...inputs, catalog, evidence }), proof);
    assert.throws(() => readTerminalAuthorization({ ...inputs, catalog, evidence,
      repoIdentity: { ...repoIdentity, repo_id: 43 } }));
    assert.throws(() => readTerminalAuthorization({ ...inputs, catalog, evidence,
      cliIdentity: { ...cliIdentity, binarySha256: 'c'.repeat(64) } }));
    assert.throws(() => readTerminalAuthorization({ ...inputs, catalog, evidence: { ...evidence,
      revokedRefs: [terminalRevocationRef(model)] } }));
    assert.equal(independentTerminalForRoute(proof, { ...route, run_attempt: 2 }, evidence), null);
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('independent proof creation fails closed when the explicit-owner signal is absent or invalid', () => {
  for (const ownerConfigurationExplicitlyConfigured of [undefined, false, 'true', 'invalid']) {
    const runTemp = mkdtempSync(join(tmpdir(), 'ocr-terminal-proof-owner-config-'));
    try {
      mkdirSync(join(runTemp, 'ocr-routing'));
      assert.throws(() => writeTerminalAuthorization({
        runTemp, binding, route, model, cliIdentity, repoIdentity,
        ...(ownerConfigurationExplicitlyConfigured === undefined
          ? {} : { ownerConfigurationExplicitlyConfigured }),
      }), { message: 'ROUTING_ACTIVATION_DENIED' });
      assert.equal(existsSync(join(runTemp, 'ocr-routing', 'terminal-authorization.json')), false);
    } finally { rmSync(runTemp, { recursive: true, force: true }); }
  }
});

test('attempted terminal proof is kept only when any batch used it and revalidated for audit and upload', () => {
  const readAttempted = terminalAuthorization.readAttemptedTerminalAuthorization;
  assert.equal(typeof readAttempted, 'function');
  if (typeof readAttempted !== 'function') return;

  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-terminal-attempt-proof-'));
  const proofPath = join(runTemp, 'ocr-routing', 'terminal-authorization.json');
  const inputs = { runTemp, binding, route, model, cliIdentity, repoIdentity,
    ownerConfigurationExplicitlyConfigured: true };
  try {
    mkdirSync(join(runTemp, 'ocr-routing'));
    writeTerminalAuthorization(inputs);
    assert.equal(readAttempted({ ...inputs, attempts: [
      { model: 'certified-primary', batch_index: 1, event: 'attempt_started' },
      { model: 'certified-fallback', batch_index: 2, event: 'attempt_completed' },
    ], catalog, evidence }), null);
    assert.equal(existsSync(proofPath), false);
    assert.throws(() => readAttempted({ ...inputs,
      attempts: [{ model, batch_index: 2, event: 'attempt_started' }], catalog, evidence }),
    { message: 'ROUTING_ACTIVATION_DENIED' });

    const proof = writeTerminalAuthorization(inputs);
    for (const ownerConfigurationExplicitlyConfigured of [false, 'true']) {
      assert.throws(() => readTerminalAuthorization({ ...inputs,
        ownerConfigurationExplicitlyConfigured, catalog, evidence }),
      { message: 'ROUTING_ACTIVATION_DENIED' });
    }
    assert.deepEqual(readAttempted({ ...inputs, attempts: [
      { model: 'certified-primary', batch_index: 1, event: 'attempt_started' },
      { model, batch_index: 2, event: 'attempt_started' },
    ], catalog, evidence }), proof);
    assert.equal(existsSync(proofPath), true);

    writeTerminalAuthorization(inputs);
    writeFileSync(proofPath, '{"schema_version":"invalid"}');
    assert.throws(() => readAttempted({ ...inputs,
      attempts: [{ model, batch_index: 1, event: 'attempt_started' }], catalog, evidence }),
      { message: 'ROUTING_ACTIVATION_DENIED' });

    rmSync(proofPath);
    writeTerminalAuthorization(inputs);
    assert.throws(() => readAttempted({ ...inputs,
      attempts: [{ model, batch_index: 1, event: 'attempt_started' }], catalog,
      evidence: { ...evidence, revokedRefs: [terminalRevocationRef(model)] } }),
    { message: 'ROUTING_ACTIVATION_DENIED' });
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});

test('attempted pinned terminal model does not require independent-terminal proof', () => {
  const runTemp = mkdtempSync(join(tmpdir(), 'ocr-pinned-terminal-attempt-'));
  const proofPath = join(runTemp, 'ocr-routing', 'terminal-authorization.json');
  const pinned = pinnedTerminalEvidence();
  const pinnedRoute = { ...route, selected_model_id: model, fallback_models: [] };
  try {
    mkdirSync(join(runTemp, 'ocr-routing'));
    assert.equal(terminalAuthorization.readAttemptedTerminalAuthorization({
      attempts: [{ model, batch_index: 1, event: 'attempt_started' }],
      runTemp, binding, route: pinnedRoute, model, cliIdentity, repoIdentity,
      ownerConfigurationExplicitlyConfigured: true, ...pinned,
    }), null);
    assert.equal(existsSync(proofPath), false);
  } finally { rmSync(runTemp, { recursive: true, force: true }); }
});
