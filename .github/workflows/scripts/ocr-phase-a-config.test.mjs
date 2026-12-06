import assert from 'node:assert/strict';
import test from 'node:test';

import { resolvePhaseAMode } from './ocr-phase-a-config.mjs';

test('resolvePhaseAMode defaults absent and empty input to off', () => {
  for (const value of [undefined, null, '']) {
    const result = resolvePhaseAMode(value);
    assert.deepEqual(result, { valid: true, mode: 'off', reason: null });
    assert.equal(Object.isFrozen(result), true);
  }
});

test('resolvePhaseAMode accepts only exact off and enabled values', () => {
  for (const [value, mode] of [['off', 'off'], ['enabled', 'enabled']]) {
    assert.deepEqual(resolvePhaseAMode(value), { valid: true, mode, reason: null });
  }
});

test('resolvePhaseAMode rejects malformed values safely', () => {
  for (const value of ['Enable', 'enabled ', 'true', false, {}]) {
    const result = resolvePhaseAMode(value);
    assert.deepEqual(result, {
      valid: false,
      mode: 'off',
      reason: 'PHASE_A_CONFIGURATION_INVALID',
    });
    assert.equal(Object.isFrozen(result), true);
  }
});
