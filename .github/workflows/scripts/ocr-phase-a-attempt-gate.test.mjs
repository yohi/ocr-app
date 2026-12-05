import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { authorizePhaseAAttempt } from './ocr-phase-a-attempt-gate.mjs';

const prompt = 'fixed verified prompt';
const validAttempt = {
  activation: {
    ownerApproved: true,
    allowed: true,
    repo: 'owner/repo',
    modelId: 'review-model',
    destination: 'antigravity',
    sourceManifestSha256: 'c'.repeat(64),
    expiresAt: '2099-01-01T00:00:00.000Z',
  },
  repoIdentity: { repo_id: 1, full_name: 'owner/repo' },
  snapshots: {
    baseTipSha: 'd'.repeat(40),
    mergeBaseSha: 'b'.repeat(40),
    headSha: 'a'.repeat(40),
  },
  mode: 'off',
  modelId: 'review-model',
  destination: 'antigravity',
  sourceManifestSha256: 'c'.repeat(64),
  batchId: 'batch-001-0123456789abcdef',
  prompt,
  promptBytes: Buffer.byteLength(prompt, 'utf8'),
  promptSha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
  now: '2026-12-04T00:00:00.000Z',
};

test('Phase A stays denied for a contract-valid attempt without a trusted route binding', async () => {
  assert.equal(validAttempt.mode, 'off');
  assert.equal(validAttempt.promptBytes, Buffer.byteLength(validAttempt.prompt, 'utf8'));
  assert.equal(
    validAttempt.promptSha256,
    createHash('sha256').update(validAttempt.prompt, 'utf8').digest('hex'),
  );
  for (const attempt of [
    validAttempt,
    { ...validAttempt, activation: null },
    { ...validAttempt, sourceManifestSha256: '0'.repeat(64) },
    { ...validAttempt, destination: 'other-destination' },
    { ...validAttempt, promptBytes: 1 },
  ]) {
    assert.equal(await authorizePhaseAAttempt(attempt), false);
  }
});

test('Phase A accepts only a prompt-bound model on the enabled enforce route', async () => {
  const attempt = {
    ...validAttempt,
    mode: 'enforce',
    modelId: 'review-model',
  };
  const binding = {
    requestedMode: 'enabled',
    routeMode: 'enforce',
    expectedBinding: { mode: 'enforce', headSha: validAttempt.snapshots.headSha },
    repoIdentity: validAttempt.repoIdentity,
    snapshots: validAttempt.snapshots,
    sourceManifestSha256: validAttempt.sourceManifestSha256,
    phaseAAttempt: validAttempt,
    route: { selected_model_id: 'review-model', fallback_models: ['fallback-model'] },
  };
  const authorizeBeforeSpawn = async modelId => modelId === 'review-model';

  assert.equal(await authorizePhaseAAttempt(attempt, { ...binding, authorizeBeforeSpawn }), true);
  assert.equal(await authorizePhaseAAttempt(
    { ...attempt, modelId: 'unselected-model' },
    { ...binding, authorizeBeforeSpawn },
  ), false);
  assert.equal(await authorizePhaseAAttempt(
    attempt,
    { ...binding, routeMode: 'shadow', authorizeBeforeSpawn },
  ), false);
  assert.equal(await authorizePhaseAAttempt(
    attempt,
    { ...binding, expectedBinding: { ...binding.expectedBinding, headSha: 'f'.repeat(40) }, authorizeBeforeSpawn },
  ), false);
});

test('Phase A fails closed when the repository identity is absent', async () => {
  const attempt = { ...validAttempt, mode: 'enforce' };
  const binding = {
    requestedMode: 'enabled',
    routeMode: 'enforce',
    expectedBinding: { mode: 'enforce', headSha: validAttempt.snapshots.headSha },
    repoIdentity: validAttempt.repoIdentity,
    snapshots: validAttempt.snapshots,
    sourceManifestSha256: validAttempt.sourceManifestSha256,
    phaseAAttempt: attempt,
    route: { selected_model_id: 'review-model', fallback_models: ['fallback-model'] },
  };
  const authorizeBeforeSpawn = async modelId => modelId === 'review-model';

  for (const repoIdentity of [undefined, {}, 'owner/repo']) {
    assert.equal(await authorizePhaseAAttempt(
      { ...attempt, repoIdentity },
      { ...binding, repoIdentity, phaseAAttempt: { ...attempt, repoIdentity }, authorizeBeforeSpawn },
    ), false, `repoIdentity=${String(repoIdentity)} must stay denied`);
  }
});

test('Phase A fails closed when the prompt binding fields are absent or malformed', async () => {
  const attempt = { ...validAttempt, mode: 'enforce' };
  const binding = {
    requestedMode: 'enabled',
    routeMode: 'enforce',
    expectedBinding: { mode: 'enforce', headSha: validAttempt.snapshots.headSha },
    repoIdentity: validAttempt.repoIdentity,
    snapshots: validAttempt.snapshots,
    sourceManifestSha256: validAttempt.sourceManifestSha256,
    phaseAAttempt: attempt,
    route: { selected_model_id: 'review-model', fallback_models: ['fallback-model'] },
  };
  const authorizeBeforeSpawn = async modelId => modelId === 'review-model';

  const variants = [
    ['prompt', undefined],
    ['promptBytes', undefined],
    ['promptSha256', undefined],
    ['prompt', ''],
    ['promptBytes', 0],
    ['promptBytes', 60_001],
    ['promptSha256', 'z'.repeat(64)],
  ];
  for (const [key, value] of variants) {
    const broken = { ...attempt, [key]: value };
    assert.equal(await authorizePhaseAAttempt(
      broken,
      { ...binding, phaseAAttempt: broken, authorizeBeforeSpawn },
    ), false, `${key}=${String(value)} must stay denied`);
  }
});
