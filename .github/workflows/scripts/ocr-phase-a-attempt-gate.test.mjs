import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizePhaseAAttempt } from './ocr-phase-a-attempt-gate.mjs';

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
  mode: 'review',
  modelId: 'review-model',
  destination: 'antigravity',
  sourceManifestSha256: 'c'.repeat(64),
  batchId: 'batch-001-0123456789abcdef',
  prompt: 'fixed verified prompt',
  promptBytes: Buffer.byteLength('fixed verified prompt', 'utf8'),
  promptSha256: 'f'.repeat(64),
  now: '2026-12-04T00:00:00.000Z',
};

test('Phase A stays denied without a trusted Owner activation verifier', () => {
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
