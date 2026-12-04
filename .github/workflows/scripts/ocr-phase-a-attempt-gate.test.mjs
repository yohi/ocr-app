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

test('Phase A stays denied for a contract-valid attempt without a trusted Owner verifier', () => {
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
    assert.equal(authorizePhaseAAttempt(attempt), false);
  }
});
