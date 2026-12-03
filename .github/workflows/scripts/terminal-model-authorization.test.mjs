import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { terminalModelDenialReason, terminalRevocationRef, probeTerminalModelAvailability,
  writeTerminalAuthorization, readTerminalAuthorization, independentTerminalForRoute } from './terminal-model-authorization.mjs';

const model = 'gemini-4-neon-high';
const catalog = { models: [] };
const evidence = { revokedRefs: [], index: { certifications: [] }, readEvidence: () => { throw Error('unused'); }, cliBinarySha256: 'a'.repeat(64) };
const cliIdentity = { resolvedPath: '/attested/agy', binarySha256: evidence.cliBinarySha256 };
const binding = { workflowRunId: '123', runAttempt: 1, headSha: 'b'.repeat(40), mode: 'off', decisionLlmEnabled: true };
const route = { workflow_run_id: binding.workflowRunId, run_attempt: binding.runAttempt, head_sha: binding.headSha,
  effective_mode: 'off', decision_llm_enabled: true, terminal_model_id: model };
const repoIdentity = { repo_id: 42, full_name: 'owner/repo' };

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
    const inputs = { runTemp, binding, route, model, cliIdentity, repoIdentity };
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
