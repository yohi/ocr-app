import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { authorizePhaseAAttempt } from './ocr-phase-a-attempt-gate.mjs';

const prompt = 'verified Global Opt-In prompt';
const attempt = {
  repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
  snapshots: { baseTipSha: 'd'.repeat(40), mergeBaseSha: 'b'.repeat(40), headSha: 'a'.repeat(40) },
  mode: 'off',
  modelId: 'primary',
  destination: 'antigravity',
  sourceManifestSha256: 'c'.repeat(64),
  batchId: 'batch-001-0123456789abcdef',
  prompt,
  promptBytes: Buffer.byteLength(prompt),
  promptSha256: createHash('sha256').update(prompt).digest('hex'),
};
function binding(overrides = {}) {
  return {
    requestedMode: 'enabled',
    routeMode: 'off',
    decisionLlmEnabled: true,
    expectedBinding: { mode: 'off', decisionLlmEnabled: true, headSha: attempt.snapshots.headSha },
    repoIdentity: attempt.repoIdentity,
    snapshots: attempt.snapshots,
    sourceManifestSha256: attempt.sourceManifestSha256,
    phaseAAttempt: attempt,
    route: { selected_model_id: 'primary', fallback_models: ['fallback'], terminal_model_id: 'terminal' },
    authorizedTerminalModel: 'terminal',
    authorizeBeforeSpawn: async () => true,
    ...overrides,
  };
}

test('Global Opt-In Phase A reauthorizes the selected, fallback and previously authorized terminal models', async () => {
  const calls = [];
  const input = binding({ authorizeBeforeSpawn: async model => { calls.push(model); return true; } });
  for (const modelId of ['primary', 'fallback', 'terminal']) {
    assert.equal(await authorizePhaseAAttempt({ ...attempt, modelId }, input), true);
  }
  assert.equal(await authorizePhaseAAttempt({ ...attempt, modelId: 'outside-route' }, input), false);
  assert.deepEqual(calls, ['primary', 'fallback', 'terminal']);
});

test('Global Opt-In Phase A rejects unbound route modes, authorization and prompts before model reauthorization', async () => {
  let calls = 0;
  const authorizeBeforeSpawn = async () => { calls++; return true; };
  for (const overrides of [
    { requestedMode: 'off' },
    { decisionLlmEnabled: false },
    { decisionLlmEnabled: undefined },
    { expectedBinding: { mode: 'off', headSha: attempt.snapshots.headSha } },
    { expectedBinding: { mode: 'off', decisionLlmEnabled: false, headSha: attempt.snapshots.headSha } },
    { expectedBinding: { mode: 'shadow', decisionLlmEnabled: true, headSha: attempt.snapshots.headSha } },
    { routeMode: 'shadow' },
  ]) {
    assert.equal(await authorizePhaseAAttempt(attempt, binding({ ...overrides, authorizeBeforeSpawn })), false);
  }
  for (const candidate of [
    { ...attempt, mode: 'enforce' },
    { ...attempt, prompt: 'tampered' },
    { ...attempt, promptSha256: '0'.repeat(64) },
    { ...attempt, sourceManifestSha256: '0'.repeat(64) },
    { ...attempt, modelId: 'outside-route' },
  ]) {
    assert.equal(await authorizePhaseAAttempt(candidate, binding({ authorizeBeforeSpawn })), false);
  }
  for (const authorizedTerminalModel of [undefined, null, 'another-terminal']) {
    assert.equal(await authorizePhaseAAttempt({ ...attempt, modelId: 'terminal' },
      binding({ authorizedTerminalModel, authorizeBeforeSpawn })), false);
  }
  assert.equal(calls, 0);
});

test('Global Opt-In Phase A remains denied when the existing model authorization fails', async () => {
  assert.equal(await authorizePhaseAAttempt(attempt, binding({ authorizeBeforeSpawn: async () => false })), false);
  assert.equal(await authorizePhaseAAttempt(attempt, binding({
    authorizeBeforeSpawn: async () => { throw new Error('authority unavailable'); },
  })), false);
});
